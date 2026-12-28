import type { TransferReconciliation } from "./transferContracts";
import { createInitialTransferState, type TransferDiagnostic, type TransferMutation, type TransferState, type SelectedFileMetadata, type SelectedTextMetadata, type LocalTransferProgress } from "./transferState";

export type TransferAction =
  | { type: "bind"; generation: number; sessionId: string; participantId: string; localTransportReady: boolean }
  | { type: "reset"; generation: number }
  | { type: "localReady"; generation: number; ready: boolean }
  | { type: "selected"; generation: number; file: SelectedFileMetadata | null }
  | { type: "selectedText"; generation: number; content: SelectedTextMetadata | null }
  | { type: "localProgress"; generation: number; progress: LocalTransferProgress | null; sessionId: string; transferId: string; role: "sender" | "receiver" }
  | { type: "mutation"; generation: number; mutation: TransferMutation }
  | { type: "reconciling"; generation: number; value: boolean }
  | { type: "reconciled"; generation: number; result: TransferReconciliation; preserveError?: boolean }
  | { type: "mutated"; generation: number; result: TransferReconciliation }
  | { type: "failed"; generation: number; message: string; retryAfterMs?: number | null; diagnostic?: TransferDiagnostic | null };

export function transferReducer(state: TransferState, action: TransferAction): TransferState {
  if (action.type === "reset") return createInitialTransferState(action.generation);
  if (action.type === "bind") {
    if (action.generation < state.generation) return state;
    if (action.generation !== state.generation || action.sessionId !== state.sessionId || action.participantId !== state.participantId)
      return { ...createInitialTransferState(action.generation), sessionId: action.sessionId, participantId: action.participantId, localTransportReady: action.localTransportReady };
    return { ...state, localTransportReady: action.localTransportReady };
  }
  if (action.generation !== state.generation) return state;
  switch (action.type) {
    case "localReady": return { ...state, localTransportReady: action.ready };
    case "selected": return { ...state, selectedFile: action.file, selectedText: null, error: null, diagnostic: null, retryAfterMs: null };
    case "selectedText": return { ...state, selectedText: action.content, selectedFile: null, error: null, diagnostic: null, retryAfterMs: null };
    case "localProgress": {
      const snapshot = state.snapshot;
      if (!snapshot || state.sessionId !== action.sessionId || snapshot.sessionId !== action.sessionId || snapshot.transferId !== action.transferId ||
          !["Accepted", "Transferring", "Verifying"].includes(snapshot.status) ||
          (action.role === "sender" ? snapshot.senderParticipantId !== state.participantId : snapshot.receiverParticipantId !== state.participantId)) return state;
      const current = state.localProgress;
      if (action.progress === null) {
        return current?.transferId === action.transferId && current.generation === action.generation && current.role === action.role
          ? { ...state, localProgress: null } : state;
      }
      const next = action.progress;
      if (next.generation !== action.generation || next.sessionId !== action.sessionId || next.transferId !== action.transferId || next.role !== action.role ||
          !Number.isSafeInteger(next.bytes) || !Number.isSafeInteger(next.totalBytes) || next.bytes < 0 || next.totalBytes < 0 || next.bytes > next.totalBytes ||
          next.totalBytes !== snapshot.metadata.declaredBytes || (current?.transferId === action.transferId && current.role === action.role && next.bytes < current.bytes)) return state;
      return current?.bytes === next.bytes && current.phase === next.phase ? state : { ...state, localProgress: next };
    }
    case "mutation": return { ...state, mutation: action.mutation, error: null, diagnostic: null, retryAfterMs: null };
    case "reconciling": return { ...state, reconciling: action.value };
    case "reconciled": return applySnapshot(state, action.result, false, action.preserveError ?? false);
    case "mutated": return applySnapshot(state, action.result, true);
    case "failed": return { ...state, mutation: "none", reconciling: false, error: action.message, diagnostic: action.diagnostic ?? null, retryAfterMs: action.retryAfterMs ?? null };
  }
}

function applySnapshot(state: TransferState, result: TransferReconciliation, preserveSelectedFile: boolean, preserveError = false): TransferState {
  let snapshot = result.transfer;
  const incomingRevision = result.sessionRevision ?? snapshot?.sessionRevision ?? null;
  if (incomingRevision !== null && state.sessionRevision !== null && incomingRevision < state.sessionRevision) return state;
  if (snapshot && state.snapshot && state.snapshot.sessionId === snapshot.sessionId &&
      snapshot.sessionRevision < state.snapshot.sessionRevision) snapshot = state.snapshot;
  const terminal = snapshot !== null && ["Completed", "Rejected", "Cancelled", "Failed"].includes(snapshot.status);
  const interruptedDraft = snapshot?.status === "Failed" && snapshot.terminalReason === "transport_interrupted";
  const replaced = snapshot !== null && (state.snapshot === null || snapshot.transferId !== state.snapshot.transferId);
  const localProgress = terminal || !snapshot || replaced || state.localProgress?.transferId !== snapshot.transferId ? null : state.localProgress;
  const next: TransferState = { ...state, snapshot, admissionSequence: result.nextAdmissionSequence, operationSequence: result.nextOperationSequence,
    sessionRevision: result.sessionRevision ?? snapshot?.sessionRevision ?? state.sessionRevision, mutation: "none", reconciling: false,
    selectedFile: (terminal && !interruptedDraft) || (replaced && !preserveSelectedFile) ? null : state.selectedFile,
    selectedText: (terminal && !interruptedDraft) || (replaced && !preserveSelectedFile) ? null : state.selectedText, localProgress,
    error: preserveError ? state.error : null, diagnostic: preserveError ? state.diagnostic : null, retryAfterMs: preserveError ? state.retryAfterMs : null };
  return equivalentState(state, next) ? state : next;
}

function equivalentState(left: TransferState, right: TransferState): boolean {
  const sameFile = left.selectedFile === right.selectedFile || (!!left.selectedFile && !!right.selectedFile &&
    left.selectedFile.name === right.selectedFile.name && left.selectedFile.size === right.selectedFile.size && left.selectedFile.mimeHint === right.selectedFile.mimeHint);
  return left.sessionId === right.sessionId && left.participantId === right.participantId && left.generation === right.generation &&
    sameSnapshot(left.snapshot, right.snapshot) && left.admissionSequence === right.admissionSequence && left.operationSequence === right.operationSequence &&
    left.sessionRevision === right.sessionRevision && left.mutation === right.mutation && left.reconciling === right.reconciling &&
    left.localTransportReady === right.localTransportReady && sameFile && sameText(left.selectedText, right.selectedText) && left.error === right.error &&
    left.diagnostic === right.diagnostic && sameLocalProgress(left.localProgress, right.localProgress) && left.retryAfterMs === right.retryAfterMs;
}

function sameText(left: TransferState["selectedText"], right: TransferState["selectedText"]): boolean {
  return left === right || (!!left && !!right && left.kind === right.kind && left.utf16CodeUnits === right.utf16CodeUnits && left.utf8PayloadBytes === right.utf8PayloadBytes);
}

function sameLocalProgress(left: LocalTransferProgress | null, right: LocalTransferProgress | null): boolean {
  return left === right || (!!left && !!right && left.generation === right.generation && left.sessionId === right.sessionId &&
    left.transferId === right.transferId && left.role === right.role && left.bytes === right.bytes && left.totalBytes === right.totalBytes && left.phase === right.phase);
}

function sameSnapshot(left: TransferState["snapshot"], right: TransferState["snapshot"]): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.sessionId === right.sessionId && left.transferId === right.transferId && left.senderParticipantId === right.senderParticipantId &&
    left.receiverParticipantId === right.receiverParticipantId && left.status === right.status && left.createdAt === right.createdAt && left.updatedAt === right.updatedAt &&
    left.consentDeadline === right.consentDeadline && left.acceptedAt === right.acceptedAt && left.verificationDeadline === right.verificationDeadline &&
    left.acknowledgementDeadline === right.acknowledgementDeadline && left.reconciliationDeadline === right.reconciliationDeadline && left.receivedBytes === right.receivedBytes &&
    left.transferRevision === right.transferRevision && left.sessionRevision === right.sessionRevision && left.terminalReason === right.terminalReason &&
    left.receiverReportedSuccess === right.receiverReportedSuccess && left.senderReportedSuccess === right.senderReportedSuccess &&
    left.negotiationEpoch === right.negotiationEpoch && left.readinessGeneration === right.readinessGeneration &&
    left.metadata.kind === right.metadata.kind && left.metadata.declaredBytes === right.metadata.declaredBytes && left.metadata.fileName === right.metadata.fileName &&
    left.metadata.mimeHint === right.metadata.mimeHint && left.metadata.utf16CodeUnits === right.metadata.utf16CodeUnits && left.metadata.utf8PayloadBytes === right.metadata.utf8PayloadBytes;
}
