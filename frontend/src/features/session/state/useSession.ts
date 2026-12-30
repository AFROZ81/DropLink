import { createContext, useContext } from "react";
import type { SessionState } from "../model/sessionState";
import type { TransferState } from "../../transfer/model/transferState";
import type { IceCandidateRequest, SdpAnswerRequest, SdpOfferRequest, SessionSignalingEvent, SignalingInvocationOutcome } from "../realtime/sessionRealtimeContracts";
import type { CompletedFileOwner } from "../../transfer/engine/completedFileOwner";
import type { FileQueueAddResult, FileQueueBinding, FileQueueSnapshot } from "../../transfer/model/fileQueueState";
import type { DiagnosticSnapshot } from "../../diagnostics/runtimeDiagnostics";

export type SessionSignalingHandoffFailure =
  | "early_offer_expired"
  | "early_offer_conflict"
  | "early_offer_not_applicable"
  | "early_signaling_expired"
  | "early_signaling_conflict"
  | "early_signaling_overflow"
  | "early_signaling_not_applicable";

export interface SessionSignalingConsumer {
  /** Events are transport-validated; the consumer still checks role, negotiation, and authoritative lifecycle state. */
  onEvent(event: SessionSignalingEvent): void;
  onFailure(failure: SessionSignalingHandoffFailure): void;
}

export interface SessionContextValue {
  state: SessionState;
  transferState?: TransferState;
  completedFileOwner?: CompletedFileOwner;
  fileQueue?: FileQueueSnapshot;
  beginFileSelection?(): FileQueueBinding | null;
  addFilesToQueue?(files: readonly File[], expectedOwner: FileQueueBinding | null): FileQueueAddResult;
  removeQueuedFile?(itemId: string): boolean;
  startFileQueue?(): Promise<boolean>;
  continueFileQueue?(): Promise<boolean>;
  cancelRemainingFiles?(): boolean;
  discardFileQueue?(): boolean;
  clearFileQueue?(): boolean;
  reconcileFileQueue?(): Promise<boolean>;
  selectTransferFile?(file: File | null): boolean;
  selectTransferText?(kind: "Text" | "Link", value: string): boolean;
  requestTransfer?(): Promise<boolean>;
  acceptTransfer?(): Promise<boolean>;
  rejectTransfer?(): Promise<boolean>;
  cancelTransfer?(): Promise<boolean>;
  refreshTransfer?(): Promise<void>;
  create(): Promise<boolean>;
  join(pairingCode: string): Promise<boolean>;
  refreshStatus(): Promise<boolean>;
  approvePending(expectedParticipantId: string): Promise<boolean>;
  rejectPending(expectedParticipantId: string): Promise<boolean>;
  withdraw(): Promise<boolean>;
  close(): Promise<boolean>;
  reconnectRealtime(): Promise<boolean>;
  retryConnection?(): Promise<boolean>;
  outgoingSharingAvailable?: boolean;
  localPreparationAvailable?: boolean;
  getDiagnosticSnapshot?(): DiagnosticSnapshot;
  /** Optional only to keep isolated component hook mocks minimal; SessionProvider always supplies these. */
  subscribeSignaling?(consumer: SessionSignalingConsumer): () => void;
  sendSignalingOffer?(request: SdpOfferRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<SignalingInvocationOutcome>;
  sendSignalingAnswer?(request: SdpAnswerRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<SignalingInvocationOutcome>;
  sendSignalingIceCandidate?(request: IceCandidateRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<SignalingInvocationOutcome>;
  dismissOutcome(): void;
  reset(): void;
}

export const SessionContext = createContext<SessionContextValue | null>(null);

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used within SessionProvider.");
  return value;
}
