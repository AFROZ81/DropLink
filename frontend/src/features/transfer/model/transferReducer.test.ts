import { describe, expect, it } from "vitest";
import { transferReducer } from "./transferReducer";
import { createInitialTransferState } from "./transferState";

describe("transferReducer", () => {
  it("binds state to one generation and ignores obsolete responses", () => {
    let state = createInitialTransferState(2);
    state = transferReducer(state, { type: "bind", generation: 2, sessionId: "session", participantId: "participant", localTransportReady: true });
    state = transferReducer(state, { type: "failed", generation: 1, message: "obsolete" });
    expect(state).toMatchObject({ generation: 2, sessionId: "session", participantId: "participant", error: null });
  });

  it("preserves render-state identity for equivalent authoritative snapshots", () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const transferId = "22222222-2222-4222-8222-222222222222";
    const transfer = { sessionId, transferId, senderParticipantId: "33333333-3333-4333-8333-333333333333",
      receiverParticipantId: "44444444-4444-4444-8444-444444444444", metadata: { kind: "File" as const, declaredBytes: 1, fileName: "x.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Transferring" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", consentDeadline: "2026-01-01T00:01:00Z",
      acceptedAt: "2026-01-01T00:00:01Z", verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 1,
      transferRevision: 3, sessionRevision: 12, terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false };
    let state = transferReducer(createInitialTransferState(1), { type: "bind", generation: 1, sessionId, participantId: transfer.senderParticipantId, localTransportReady: true });
    state = transferReducer(state, { type: "reconciled", generation: 1, result: { transfer, nextAdmissionSequence: 2, nextOperationSequence: 4, sessionRevision: 12 } });
    const equivalent = transferReducer(state, { type: "reconciled", generation: 1, result: { transfer: { ...transfer, metadata: { ...transfer.metadata } }, nextAdmissionSequence: 2, nextOperationSequence: 4, sessionRevision: 12 } });
    expect(equivalent).toBe(state);
    const advancedTransport = transferReducer(state, { type: "reconciled", generation: 1, result: { transfer: { ...transfer,
      readinessGeneration: "2", sessionRevision: 13 }, nextAdmissionSequence: 2, nextOperationSequence: 4, sessionRevision: 13 } });
    expect(advancedTransport).not.toBe(state);
    expect(advancedTransport.snapshot?.readinessGeneration).toBe("2");
  });

  it("keeps local progress monotonic and bound to its generation, transfer and role", () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const transferId = "22222222-2222-4222-8222-222222222222";
    const senderId = "33333333-3333-4333-8333-333333333333";
    const receiverId = "44444444-4444-4444-8444-444444444444";
    const transfer = { sessionId, transferId, senderParticipantId: senderId, receiverParticipantId: receiverId,
      metadata: { kind: "File" as const, declaredBytes: 10, fileName: "x.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Transferring" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", consentDeadline: "2026-01-01T00:01:00Z",
      acceptedAt: "2026-01-01T00:00:01Z", verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0,
      transferRevision: 3, sessionRevision: 12, terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false };
    let state = transferReducer(createInitialTransferState(1), { type: "bind", generation: 1, sessionId, participantId: senderId, localTransportReady: true });
    state = transferReducer(state, { type: "reconciled", generation: 1, result: { transfer, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 12 } });
    const progress = { generation: 1, sessionId, transferId, role: "sender" as const, bytes: 6, totalBytes: 10, phase: "transferring" as const };
    state = transferReducer(state, { type: "localProgress", generation: 1, sessionId, transferId, role: "sender", progress });
    const regressed = transferReducer(state, { type: "localProgress", generation: 1, sessionId, transferId, role: "sender", progress: { ...progress, bytes: 5 } });
    expect(regressed).toBe(state);
    const wrongRole = transferReducer(state, { type: "localProgress", generation: 1, sessionId, transferId, role: "receiver", progress: { ...progress, role: "receiver", bytes: 9 } });
    expect(wrongRole).toBe(state);
    const obsolete = transferReducer(state, { type: "localProgress", generation: 0, sessionId, transferId, role: "sender", progress: { ...progress, generation: 0, bytes: 9 } });
    expect(obsolete).toBe(state);
    const wrongTransfer = transferReducer(state, { type: "localProgress", generation: 1, sessionId, transferId: "55555555-5555-4555-8555-555555555555", role: "sender",
      progress: { ...progress, transferId: "55555555-5555-4555-8555-555555555555", bytes: 9 } });
    expect(wrongTransfer).toBe(state);
    const terminal = transferReducer(state, { type: "mutated", generation: 1, result: { transfer: { ...transfer, status: "Completed" as const,
      transferRevision: 4, sessionRevision: 13 }, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 13 } });
    expect(terminal.localProgress).toBeNull();
    const nextGeneration = transferReducer(state, { type: "bind", generation: 2, sessionId, participantId: senderId, localTransportReady: true });
    expect(nextGeneration.localProgress).toBeNull();
  });

  it("preserves local selected content only for transport-interrupted failure drafts", () => {
    const transfer = { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "33333333-3333-4333-8333-333333333333", receiverParticipantId: "44444444-4444-4444-8444-444444444444",
      metadata: { kind: "Text" as const, declaredBytes: 5, fileName: null, mimeHint: null, utf16CodeUnits: 5, utf8PayloadBytes: 5 },
      status: "Failed" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", consentDeadline: "2026-01-01T00:01:00Z",
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0,
      transferRevision: 2, sessionRevision: 10, terminalReason: "transport_interrupted", negotiationEpoch: "1", readinessGeneration: "2",
      receiverReportedSuccess: false, senderReportedSuccess: false };
    let state = transferReducer(createInitialTransferState(1), { type: "bind", generation: 1, sessionId: transfer.sessionId,
      participantId: transfer.senderParticipantId, localTransportReady: true });
    state = transferReducer(state, { type: "selectedText", generation: 1, content: { kind: "Text", utf16CodeUnits: 5, utf8PayloadBytes: 5 } });
    state = transferReducer(state, { type: "mutated", generation: 1, result: { transfer, nextAdmissionSequence: 2,
      nextOperationSequence: 2, sessionRevision: 10 } });
    expect(state.selectedText).toEqual({ kind: "Text", utf16CodeUnits: 5, utf8PayloadBytes: 5 });

    const ordinaryFailure = transferReducer(state, { type: "mutated", generation: 1, result: { transfer: { ...transfer,
      transferId: "55555555-5555-4555-8555-555555555555", terminalReason: "local_transfer_failed", sessionRevision: 11 },
      nextAdmissionSequence: 2, nextOperationSequence: 3, sessionRevision: 11 } });
    expect(ordinaryFailure.selectedText).toBeNull();
  });
});
