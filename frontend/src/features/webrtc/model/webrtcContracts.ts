import type { SessionContextValue } from "../../session/state/useSession";

export type WebRtcLocalStatus =
  | "new"
  | "connecting"
  | "connected"
  | "temporarily_disconnected"
  | "failed"
  | "closed";

export type PeerConnectionCreationFailure = "unsupported" | "construction_failed";

export type PeerConnectionFactoryResult =
  | { created: true; connection: RTCPeerConnection }
  | { created: false; failure: PeerConnectionCreationFailure };

export interface WebRtcSessionIdentity {
  sessionId: string;
  participantId: string;
  role: "Creator" | "Joiner";
  generation: number;
  /** Provider-owned token scoped to this exact session generation. */
  ownershipScope: object;
}

export type WebRtcDataChannelStatus = "not_created" | "connecting" | "open" | "closing" | "closed" | "error";

export interface WebRtcSessionAuthorization {
  status: string;
  permission: string;
  signalRReady: boolean;
}

export interface WebRtcControllerCallbacks {
  onStatus(status: WebRtcLocalStatus): void;
  onDataChannelStatus?(status: WebRtcDataChannelStatus): void;
  onReadiness?(ready: boolean): void;
}

export interface WebRtcMonotonicClock {
  now(): number;
}

export interface WebRtcNegotiationBudget {
  readonly startedAt: number;
  readonly deadlineAt: number;
  remainingMs(): number;
  isExpired(): boolean;
}

export interface CreateWebRtcSessionControllerOptions {
  identity: WebRtcSessionIdentity;
  authorization: WebRtcSessionAuthorization;
  /** First monotonic observation of authoritative Connecting for this generation. */
  connectingObservedAt: number;
  callbacks: WebRtcControllerCallbacks;
  clock?: WebRtcMonotonicClock;
  signal?: AbortSignal;
  /** Deterministic seam for tests; production uses browser cryptographic randomness. */
  createNegotiationId?: () => string;
}

export type WebRtcNegotiationFailure =
  | "already_started"
  | "signaling_unavailable"
  | "secure_random_unavailable"
  | "invalid_negotiation_id"
  | "invalid_or_conflicting_signal"
  | "unexpected_signal"
  | "ice_exchange_deferred"
  | "candidate_buffer_overflow"
  | "handoff_failed"
  | "browser_operation_failed"
  | "relay_rejected"
  | "relay_outcome_ambiguous"
  | "deadline_exceeded"
  | "cancelled"
  | "obsolete";

export type WebRtcNegotiationResult =
  | { succeeded: true; negotiationId: string }
  | { succeeded: false; failure: WebRtcNegotiationFailure };

/** Uses the existing provider's typed H.2 boundary; H.4 does not own a SignalR connection. */
export type WebRtcSignalingBoundary = Pick<SessionContextValue,
  "subscribeSignaling" | "sendSignalingOffer" | "sendSignalingAnswer" | "sendSignalingIceCandidate">;

export const WEBRTC_DATA_CHANNEL_LABEL = "droplink-content-v1";
export const WEBRTC_DATA_CHANNEL_PROTOCOL = "droplink.v1";
export const WEBRTC_SIGNALING_INVOCATION_CAP_MS = 10_000;

/** H.5 candidate queue limits apply collectively to both directions. */
export const WEBRTC_CANDIDATE_QUEUE_MAX_COUNT = 64;
export const WEBRTC_CANDIDATE_QUEUE_MAX_BYTES = 128 * 1024;
export const WEBRTC_CANDIDATE_DEDUP_MAX_IDENTITIES = 64;

export const WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS = 20_000;
/** Provisional local grace period for passive recovery of the same peer connection. */
export const WEBRTC_LOCAL_INTERRUPTION_GRACE_MS = 10_000;
