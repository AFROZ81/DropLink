import type { TransferSnapshot } from "./transferContracts";

export type TransferMutation = "admission" | "accept" | "reject" | "cancel" | "start" | "progress" | "verifying" | "outcome" | "none";
export interface SelectedFileMetadata { name: string; size: number; mimeHint: string | null; }
export interface SelectedTextMetadata { kind: "Text" | "Link"; utf16CodeUnits: number; utf8PayloadBytes: number; }
export interface LocalTransferProgress {
  readonly generation: number;
  readonly sessionId: string;
  readonly transferId: string;
  readonly role: "sender" | "receiver";
  readonly bytes: number;
  readonly totalBytes: number;
  readonly phase: "waiting" | "transferring" | "finalizing";
}
export interface TransferDiagnostic { readonly requestCategory: string; readonly status: number | null; readonly code: string | null; readonly retryAfterMs: number | null; }
export interface TransferState {
  generation: number; sessionId: string | null; participantId: string | null;
  snapshot: TransferSnapshot | null; admissionSequence: number | null; operationSequence: number | null;
  sessionRevision: number | null; mutation: TransferMutation; reconciling: boolean;
  localTransportReady: boolean; selectedFile: SelectedFileMetadata | null; selectedText: SelectedTextMetadata | null; error: string | null; diagnostic: TransferDiagnostic | null;
  localProgress: LocalTransferProgress | null;
  retryAfterMs: number | null;
}
export function createInitialTransferState(generation = 0): TransferState {
  return { generation, sessionId: null, participantId: null, snapshot: null, admissionSequence: null, operationSequence: null,
    sessionRevision: null, mutation: "none", reconciling: false, localTransportReady: false, selectedFile: null, selectedText: null, error: null, diagnostic: null,
    localProgress: null, retryAfterMs: null };
}
