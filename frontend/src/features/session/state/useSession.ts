import { createContext, useContext } from "react";
import type { SessionState } from "../model/sessionState";
import type { IceCandidateRequest, SdpAnswerRequest, SdpOfferRequest, SessionSignalingEvent, SignalingInvocationOutcome } from "../realtime/sessionRealtimeContracts";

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
  create(): Promise<boolean>;
  join(pairingCode: string): Promise<boolean>;
  refreshStatus(): Promise<boolean>;
  approvePending(expectedParticipantId: string): Promise<boolean>;
  rejectPending(expectedParticipantId: string): Promise<boolean>;
  withdraw(): Promise<boolean>;
  close(): Promise<boolean>;
  reconnectRealtime(): Promise<boolean>;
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
