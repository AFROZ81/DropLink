import { parseSessionSignalingEvent, validateSessionSignalingRequest } from "../../session/realtime/sessionRealtimeContracts";
import type { SessionSignalingConsumer } from "../../session/state/useSession";
import { createPeerConnection, type PeerConnectionFactoryOptions } from "./peerConnectionFactory";
import type {
  CreateWebRtcSessionControllerOptions,
  PeerConnectionCreationFailure,
  WebRtcDataChannelStatus,
  WebRtcLocalStatus,
  WebRtcMonotonicClock,
  WebRtcNegotiationBudget,
  WebRtcNegotiationFailure,
  WebRtcNegotiationResult,
  WebRtcSessionAuthorization,
  WebRtcSessionIdentity,
  WebRtcSignalingBoundary,
} from "../model/webrtcContracts";
import {
  WEBRTC_DATA_CHANNEL_LABEL,
  WEBRTC_DATA_CHANNEL_PROTOCOL,
  WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS,
  WEBRTC_LOCAL_INTERRUPTION_GRACE_MS,
  WEBRTC_SIGNALING_INVOCATION_CAP_MS,
  WEBRTC_CANDIDATE_QUEUE_MAX_BYTES,
  WEBRTC_CANDIDATE_QUEUE_MAX_COUNT,
  WEBRTC_CANDIDATE_DEDUP_MAX_IDENTITIES,
} from "../model/webrtcContracts";
import type { AnswerReceived, IceCandidateReceived, IceCandidateRequest, OfferReceived, SessionSignalingEvent } from "../../session/realtime/sessionRealtimeContracts";
import { DataChannelTransport } from "../../transfer/transport/dataChannelTransport";
import type { DataChannelTransportFailure, DataChannelTransportMessage, DataChannelTransportResult } from "../../transfer/transport/dataChannelTransport";
import type { TransferControlMessage } from "../../transfer/protocol/transferControlMessages";
import type { BinaryChunkFrame } from "../../transfer/protocol/binaryFrameCodec";
import type { TransferAuthorizationCapability, TransferDataChannelPort } from "../../transfer/state/transferCoordinator";

export type WebRtcControllerCreationFailure =
  | PeerConnectionCreationFailure
  | "invalid_identity"
  | "not_authorized"
  | "budget_expired"
  | "cancelled"
  | "already_owned";

export type WebRtcControllerCreationResult =
  | { created: true; controller: WebRtcSessionController }
  | { created: false; failure: WebRtcControllerCreationFailure };

export interface WebRtcPeerConnectionFactory {
  create(options?: PeerConnectionFactoryOptions): ReturnType<typeof createPeerConnection>;
}

const defaultClock: WebRtcMonotonicClock = { now: () => globalThis.performance?.now() ?? Date.now() };
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const zeroGuid = "00000000-0000-0000-0000-000000000000";
const activeOwners = new WeakMap<object, WebRtcSessionController>();
const retiredOwners = new WeakSet<object>();
const stopped = Symbol("negotiation_stopped");

type OperationRace<T> = { kind: "value"; value: T } | { kind: "error" } | { kind: "stopped" } | { kind: "timeout" };
interface CandidateQueueEntry { request: IceCandidateRequest; bytes: number; }

/** Owns one generation-scoped native peer connection and its single initial SDP negotiation. */
export class WebRtcSessionController {
  private readonly identityValue: WebRtcSessionIdentity;
  private readonly connection: RTCPeerConnection;
  private readonly budgetValue: WebRtcNegotiationBudget;
  private readonly onStatus: (status: WebRtcLocalStatus) => void;
  private readonly callbacks: CreateWebRtcSessionControllerOptions["callbacks"];
  private readonly replacementAuthorization: WebRtcSessionAuthorization["replacement"] | null;
  private readonly clock: WebRtcMonotonicClock;
  private readonly abortSignal?: AbortSignal;
  private statusValue: WebRtcLocalStatus = "new";
  private initialized = false;
  private disposed = false;
  private readonly ownerKey: object;
  private readonly connectionChanged: () => void;
  private readonly iceChanged: () => void;
  private readonly abort: () => void;
  private dataChannel: RTCDataChannel | null = null;
  private dataChannelTransport: DataChannelTransport | null = null;
  private transferPortSource: DataChannelTransport | null = null;
  private transferPortValue: TransferDataChannelPort | null = null;
  private dataChannelHandler: ((event: RTCDataChannelEvent) => void) | null = null;
  private dataChannelStateHandler: (() => void) | null = null;
  private dataChannelErrorHandler: (() => void) | null = null;
  private dataChannelStatusValue: WebRtcDataChannelStatus = "not_created";
  private transferAuthorization: TransferAuthorizationCapability | null = null;
  private localReady = false;
  private establishmentCompleted = false;
  private interruptionDeadline: number | null = null;
  private interruptionReported = false;
  private iceCandidateHandler: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  private negotiationAttempted = false;
  private negotiationId: string | null = null;
  private expectedReplacementNegotiationId: string | null = null;
  private remoteSenderId: string | null = null;
  private receivedOffer: OfferReceived | null = null;
  private receivedAnswer: AnswerReceived | null = null;
  private answerRelayAccepted = false;
  private answerResolver: ((answer: AnswerReceived) => void) | null = null;
  private readonly inboundCandidates: CandidateQueueEntry[] = [];
  private readonly outboundCandidates: CandidateQueueEntry[] = [];
  private readonly inboundCandidateIdentities = new Set<string>();
  private readonly inboundCandidateIdentityOrder: string[] = [];
  private readonly outboundCandidateIdentities = new Set<string>();
  private readonly outboundCandidateIdentityOrder: string[] = [];
  private retainedCandidateCount = 0;
  private retainedCandidateBytes = 0;
  private inboundCandidateDrain: Promise<void> | null = null;
  private outboundCandidateDrain: Promise<void> | null = null;
  private outboundCandidatesAccepted = false;
  private remoteDescriptionApplied = false;
  private pendingCandidateNegotiationId: string | null = null;
  private sendIceCandidate: NonNullable<WebRtcSignalingBoundary["sendSignalingIceCandidate"]> | null = null;
  private signalingUnsubscribe: (() => void) | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private interruptionTimer: ReturnType<typeof setTimeout> | null = null;
  private negotiationPromise: Promise<WebRtcNegotiationResult> | null = null;
  private resolveNegotiation: ((result: WebRtcNegotiationResult) => void) | null = null;
  private negotiationSettled = false;
  private negotiationSucceeded = false;
  private readonly interruption: Promise<{ kind: "stopped" }>;
  private interrupt!: () => void;

  private constructor(options: CreateWebRtcSessionControllerOptions, connection: RTCPeerConnection, clock: WebRtcMonotonicClock) {
    this.identityValue = { ...options.identity };
    this.connection = connection;
    this.onStatus = options.callbacks.onStatus;
    this.callbacks = options.callbacks;
    this.replacementAuthorization = options.authorization.replacement ? { ...options.authorization.replacement } : null;
    this.clock = clock;
    this.abortSignal = options.signal;
    this.optionsCreateNegotiationId = options.createNegotiationId;
    this.ownerKey = options.identity.ownershipScope;
    this.budgetValue = createBudget(options.connectingObservedAt ?? clock.now(), clock);
    this.connectionChanged = () => this.publishState();
    this.iceChanged = () => this.publishState();
    this.abort = () => this.dispose();
    this.interruption = new Promise((resolve) => { this.interrupt = () => resolve({ kind: "stopped" }); });
  }

  static create(
    options: CreateWebRtcSessionControllerOptions,
    factory: WebRtcPeerConnectionFactory = { create: createPeerConnection },
  ): WebRtcControllerCreationResult {
    if (!isValidIdentity(options.identity)) return { created: false, failure: "invalid_identity" };
    if (options.authorization.permission !== "Approved") return { created: false, failure: "not_authorized" };
    if (!options.authorization.replacement && (options.authorization.status !== "Connecting" || !options.authorization.signalRReady))
      return { created: false, failure: "not_authorized" };
    if (options.signal?.aborted) return { created: false, failure: "cancelled" };

    const clock = options.clock ?? defaultClock;
    const now = clock.now();
    if (!Number.isFinite(now)) return { created: false, failure: "budget_expired" };
    if (options.authorization.replacement) {
      const replacement = options.authorization.replacement;
      if (options.authorization.status !== "Connected" || replacement.epoch !== options.identity.negotiationEpoch ||
          replacement.readinessGeneration !== options.identity.readinessGeneration || !guidPattern.test(replacement.cycleId) ||
          !Number.isSafeInteger(replacement.revision) || replacement.revision < 0 ||
          !Number.isFinite(Date.parse(replacement.replacementDeadlineAt)) || !Number.isFinite(Date.parse(replacement.overallDeadlineAt)) ||
          Date.now() >= Date.parse(replacement.replacementDeadlineAt) || Date.now() >= Date.parse(replacement.overallDeadlineAt))
        return { created: false, failure: "not_authorized" };
    } else {
      if (options.authorization.status !== "Connecting" || !Number.isFinite(options.connectingObservedAt) ||
          options.connectingObservedAt! < 0 || options.connectingObservedAt! > now ||
          now - options.connectingObservedAt! >= WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS)
        return { created: false, failure: "budget_expired" };
    }

    if (activeOwners.has(options.identity.ownershipScope) || retiredOwners.has(options.identity.ownershipScope)) return { created: false, failure: "already_owned" };
    const result = factory.create();
    if (!result.created) return result;

    let controller: WebRtcSessionController | null = null;
    try {
      controller = new WebRtcSessionController(options, result.connection, clock);
      activeOwners.set(options.identity.ownershipScope, controller);
      if (!controller.initialize()) return { created: false, failure: "cancelled" };
    } catch {
      if (controller) controller.dispose();
      else try { result.connection.close(); } catch { /* Partially constructed resources are best-effort closed. */ }
      if (activeOwners.get(options.identity.ownershipScope) === controller) activeOwners.delete(options.identity.ownershipScope);
      return { created: false, failure: "construction_failed" };
    }
    return { created: true, controller };
  }

  get identity(): Readonly<WebRtcSessionIdentity> { return this.identityValue; }
  get status(): WebRtcLocalStatus { return this.statusValue; }
  get dataChannelStatus(): WebRtcDataChannelStatus { return this.dataChannelStatusValue; }

  /** Read-only native state projection for opt-in local diagnostics. Contains no negotiation or participant identifiers. */
  getDiagnosticStatus(): { connection: string; ice: string; signaling: string; dataChannel: string; localReady: boolean } {
    return { connection: this.connection.connectionState, ice: this.connection.iceConnectionState, signaling: this.connection.signalingState,
      dataChannel: this.dataChannel?.readyState ?? this.dataChannelStatusValue, localReady: this.isLocallyReady };
  }
  get isLocallyReady(): boolean { return this.localReady && this.isCurrent(); }
  get budget(): WebRtcNegotiationBudget { return this.budgetValue; }
  get isDisposed(): boolean { return this.disposed; }

  /** Called only after matching authoritative bilateral Ready confirms passive recovery. */
  acknowledgeAuthoritativeRecovery(epoch: string, readinessGeneration: string): boolean {
    if (this.disposed || !this.establishmentCompleted || !this.isCurrent() || epoch !== this.identityValue.negotiationEpoch || !isCanonicalCounter(readinessGeneration)) return false;
    this.clearInterruptionDeadline();
    this.identityValue.readinessGeneration = readinessGeneration;
    this.interruptionReported = false;
    return true;
  }

  /** Non-render transfer boundary; callers must still enforce authoritative admission and consent. */
  subscribeTransferMessages(listener: (message: DataChannelTransportMessage) => void): () => void {
    return this.dataChannelTransport?.subscribe(listener) ?? (() => undefined);
  }

  subscribeTransferFailures(listener: (failure: DataChannelTransportFailure) => void): () => void {
    return this.dataChannelTransport?.subscribeFailures(listener) ?? (() => undefined);
  }

  get transferDataChannelPort(): TransferDataChannelPort | null {
    const transport = this.dataChannelTransport;
    if (!transport) return null;
    if (this.transferPortSource === transport && this.transferPortValue) return this.transferPortValue;
    const port: TransferDataChannelPort = {
      get limit() { return transport.negotiatedLimit.kind === "finite" ? transport.negotiatedLimit.bytes : transport.negotiatedLimit.kind === "unlimited" ? Number.POSITIVE_INFINITY : null; },
      subscribe: (listener) => transport.subscribe(listener),
      sendControl: (message, signal) => transport.sendControl(message, signal),
      sendFrame: (frame, signal) => transport.sendBinary(frame, signal),
    };
    this.transferPortSource = transport;
    this.transferPortValue = port;
    return port;
  }

  /** Infrastructure only: no current application flow calls these before I.4 authorization. */
  sendTransferControl(message: TransferControlMessage, signal?: AbortSignal): Promise<DataChannelTransportResult> {
    return this.dataChannelTransport?.sendControl(message, signal) ?? Promise.resolve({ sent: false, failure: "not_ready" });
  }

  sendTransferFrame(frame: BinaryChunkFrame, signal?: AbortSignal): Promise<DataChannelTransportResult> {
    return this.dataChannelTransport?.sendBinary(frame, signal) ?? Promise.resolve({ sent: false, failure: "not_ready" });
  }

  /** Internal provider handoff. The coordinator only supplies this after authoritative REST acceptance. */
  setTransferAuthorization(value: TransferAuthorizationCapability | null): void {
    if (!value) { this.transferAuthorization = null; return; }
    if (value.sessionId !== this.identityValue.sessionId || value.participantId !== this.identityValue.participantId ||
        value.generation !== this.identityValue.generation || (value.role !== "sender" && value.role !== "receiver") ||
        !isGuid(value.transferId) || typeof value.isValid !== "function" || !value.isValid()) { this.transferAuthorization = null; return; }
    this.transferAuthorization = { ...value };
  }

  private isTransferAuthorized(transferId: string): boolean {
    const value = this.transferAuthorization;
    return !!value && value.transferId === transferId && value.sessionId === this.identityValue.sessionId &&
      value.participantId === this.identityValue.participantId && value.generation === this.identityValue.generation &&
      this.localReady && !this.disposed && this.isCurrent() && value.isValid();
  }

  /** Starts the one role-specific initial exchange after the provider has established ownership. */
  startInitialNegotiation(signaling: WebRtcSignalingBoundary): Promise<WebRtcNegotiationResult> {
    if (this.replacementAuthorization) return Promise.resolve({ succeeded: false, failure: "not_authorized" });
    return this.startNegotiation(signaling, "initial");
  }

  /** Starts one Creator-offer/Joiner-answer exchange for this controller's backend-authorized replacement epoch. */
  startAuthorizedReplacementNegotiation(signaling: WebRtcSignalingBoundary): Promise<WebRtcNegotiationResult> {
    const replacement = this.replacementAuthorization;
    if (!replacement || replacement.epoch !== this.identityValue.negotiationEpoch ||
        replacement.readinessGeneration !== this.identityValue.readinessGeneration ||
        !Number.isFinite(Date.parse(replacement.replacementDeadlineAt)) || !Number.isFinite(Date.parse(replacement.overallDeadlineAt)) ||
        Date.now() >= Date.parse(replacement.replacementDeadlineAt) || Date.now() >= Date.parse(replacement.overallDeadlineAt))
      return Promise.resolve({ succeeded: false, failure: "not_authorized" });
    return this.startNegotiation(signaling, "replacement");
  }

  private startNegotiation(signaling: WebRtcSignalingBoundary, mode: "initial" | "replacement"): Promise<WebRtcNegotiationResult> {
    if (this.negotiationPromise) return this.negotiationPromise;
    if (this.negotiationAttempted) return Promise.resolve({ succeeded: false, failure: "already_started" });
    this.negotiationAttempted = true;

    const initialFailure = this.currentFailure();
    if (initialFailure) {
      this.failNegotiation(initialFailure);
      return Promise.resolve({ succeeded: false, failure: initialFailure });
    }
    const subscribe = signaling.subscribeSignaling;
    const sendOffer = signaling.sendSignalingOffer;
    const sendAnswer = signaling.sendSignalingAnswer;
    const sendCandidate = signaling.sendSignalingIceCandidate;
    if (!subscribe || !sendOffer || !sendAnswer || !sendCandidate) {
      this.failNegotiation("signaling_unavailable");
      return Promise.resolve({ succeeded: false, failure: "signaling_unavailable" });
    }

    this.negotiationPromise = new Promise((resolve) => { this.resolveNegotiation = resolve; });
    const replacementRemaining = mode === "replacement" && this.replacementAuthorization
      ? Math.min(Date.parse(this.replacementAuthorization.replacementDeadlineAt), Date.parse(this.replacementAuthorization.overallDeadlineAt)) - Date.now()
      : Number.POSITIVE_INFINITY;
    const remaining = Math.min(this.budgetValue.remainingMs(), replacementRemaining);
    if (remaining <= 0) {
      this.failNegotiation("deadline_exceeded");
      return this.negotiationPromise;
    }
    this.sendIceCandidate = sendCandidate;
    this.deadlineTimer = setTimeout(() => this.failNegotiation("deadline_exceeded"), remaining);

    if (this.identityValue.role === "Creator") {
      const generated = this.createNegotiationIdentifier();
      if (typeof generated !== "string") {
        this.failNegotiation(generated.failure);
        return this.negotiationPromise;
      }
      this.negotiationId = generated;
      this.notifyNegotiationStarted(generated);
    }

    const consumer: SessionSignalingConsumer = {
      onEvent: (event) => this.handleSignalingEvent(event, sendAnswer),
      onFailure: () => this.failNegotiation("handoff_failed"),
    };
    try {
      const unsubscribe = subscribe(consumer);
      if (this.disposed || !this.isCurrent()) {
        try { unsubscribe(); } catch { /* A synchronous handoff failure must not leave a consumer registered. */ }
      } else this.signalingUnsubscribe = unsubscribe;
      if (!this.isCurrent()) {
        if (!this.disposed) this.failNegotiation(this.currentFailure() ?? "obsolete");
      } else if (mode === "replacement") {
        const replacement = this.replacementAuthorization;
        const awaitPeer = signaling.awaitReplacementPeerReadiness;
        if (!replacement || !awaitPeer) {
          this.failNegotiation("signaling_unavailable");
        } else {
          const deadlineAt = Date.parse(replacement.replacementDeadlineAt) <= Date.parse(replacement.overallDeadlineAt)
            ? replacement.replacementDeadlineAt : replacement.overallDeadlineAt;
          const readiness = this.raceOperation(awaitPeer({ sessionId: this.identityValue.sessionId, recoveryCycleId: replacement.cycleId,
            negotiationEpoch: replacement.epoch, readinessGeneration: replacement.readinessGeneration,
            negotiationId: this.identityValue.role === "Creator" ? this.negotiationId : null }, deadlineAt, { signal: this.abortSignal }),
          "signaling_unavailable");
          void readiness.then((ready) => {
            this.requireCurrent();
            if (!ready.ready) { this.failNegotiation("deadline_exceeded"); return; }
            if ((this.identityValue.role === "Creator" && ready.negotiationId !== this.negotiationId) ||
                (this.identityValue.role === "Joiner" && !isGuid(ready.negotiationId))) {
              this.failNegotiation("invalid_or_conflicting_signal");
              return;
            }
            if (this.identityValue.role === "Joiner") this.expectedReplacementNegotiationId = ready.negotiationId;
            if (this.identityValue.role === "Creator") void this.runCreator(sendOffer);
          }).catch((error) => {
            if (error !== stopped && !this.negotiationSettled) this.failNegotiation("signaling_unavailable");
          });
        }
      } else if (this.identityValue.role === "Creator") {
        void this.runCreator(sendOffer);
      }
    } catch {
      this.failNegotiation("signaling_unavailable");
    }
    return this.negotiationPromise;
  }

  dispose(finalStatus: "failed" | "closed" = "closed"): void {
    if (this.disposed) return;
    const wasLocallyReady = this.localReady;
    this.localReady = false;
    this.transferAuthorization = null;
    this.disposed = true;
    this.initialized = false;
    retiredOwners.add(this.ownerKey);
    if (activeOwners.get(this.ownerKey) === this) activeOwners.delete(this.ownerKey);
    this.interrupt();
    if (wasLocallyReady) {
      try { this.callbacks.onReadiness?.(false); } catch { /* Readiness invalidation cannot block cleanup. */ }
    }
    this.clearNegotiationResources();
    this.abortSignal?.removeEventListener("abort", this.abort);
    try { this.connection.removeEventListener("connectionstatechange", this.connectionChanged); } catch { /* Idempotent cleanup. */ }
    try { this.connection.removeEventListener("iceconnectionstatechange", this.iceChanged); } catch { /* Idempotent cleanup. */ }
    this.statusValue = finalStatus;
    try { this.onStatus(finalStatus); } catch { /* Consumer callbacks cannot block resource cleanup. */ }
    this.closeOwnedChannel();
    try { this.connection.close(); } catch { /* Local teardown is best-effort and idempotent. */ }
    if (!this.negotiationSettled) this.complete({ succeeded: false, failure: "cancelled" });
  }

  private initialize(): boolean {
    if (this.initialized) return true;
    if (this.disposed) return false;
    this.initialized = true;
    try {
      this.connection.addEventListener("connectionstatechange", this.connectionChanged);
      this.connection.addEventListener("iceconnectionstatechange", this.iceChanged);
      this.abortSignal?.addEventListener("abort", this.abort, { once: true });
      if (this.abortSignal?.aborted) {
        this.dispose();
        return false;
      }
      this.publishState();
      return !this.disposed;
    } catch {
      this.dispose();
      throw new Error("Peer connection initialization failed.");
    }
  }

  private async runCreator(sendOffer: NonNullable<WebRtcSignalingBoundary["sendSignalingOffer"]>): Promise<void> {
    try {
      this.requireCurrent();
      this.registerNegotiationHandlers();
      const channel = this.connection.createDataChannel(WEBRTC_DATA_CHANNEL_LABEL, { protocol: WEBRTC_DATA_CHANNEL_PROTOCOL, ordered: true });
      if (!isExpectedChannel(channel)) {
        closeChannel(channel);
        this.failNegotiation("browser_operation_failed");
        return;
      }
      this.ownChannel(channel);

      const offer = await this.nativeOperation(() => this.connection.createOffer());
      if (offer.type !== "offer" || !offer.sdp) this.stopWith("browser_operation_failed");
      const offerRequest = validateSessionSignalingRequest("SendOffer", {
        sessionId: this.identityValue.sessionId,
        negotiationId: this.negotiationId,
        negotiationEpoch: this.identityValue.negotiationEpoch,
        sdp: offer.sdp,
      }, this.identityValue.sessionId);
      if (!offerRequest) this.stopWith("browser_operation_failed");

      await this.nativeOperation(() => this.connection.setLocalDescription(offer));
      const localSdp = this.connection.localDescription?.sdp;
      const finalRequest = validateSessionSignalingRequest("SendOffer", {
        sessionId: this.identityValue.sessionId,
        negotiationId: this.negotiationId,
        negotiationEpoch: this.identityValue.negotiationEpoch,
        sdp: localSdp,
      }, this.identityValue.sessionId);
      if (!finalRequest) this.stopWith("browser_operation_failed");

      this.requireCurrent();
      const outcome = await this.signalingOperation(() => sendOffer(finalRequest, this.invokeOptions()));
      const ambiguousReplacementOffer = !!this.replacementAuthorization && outcome.kind === "failed" && outcome.ambiguous;
      if (outcome.kind !== "accepted" && !ambiguousReplacementOffer) {
        this.failNegotiation(outcome.kind === "failed" && outcome.ambiguous ? "relay_outcome_ambiguous" : "relay_rejected");
        return;
      }
      if (!ambiguousReplacementOffer) {
        this.answerRelayAccepted = true;
        this.outboundCandidatesAccepted = true;
        await this.flushOutboundCandidates();
      }
      const answer = await this.raceOperation(this.waitForAnswer(), "browser_operation_failed");
      const parsedAnswer = validateSessionSignalingRequest("SendAnswer", answer, this.identityValue.sessionId);
      if (!parsedAnswer || answer.negotiationId !== this.negotiationId || !this.isExpectedRemote(answer.senderParticipantId))
        this.stopWith("invalid_or_conflicting_signal");
      // A matching answer proves the ambiguously acknowledged offer reached the authorized peer.
      if (ambiguousReplacementOffer) {
        this.answerRelayAccepted = true;
        this.outboundCandidatesAccepted = true;
        await this.flushOutboundCandidates();
      }
      await this.nativeOperation(() => this.connection.setRemoteDescription({ type: "answer", sdp: parsedAnswer.sdp }));
      this.remoteDescriptionApplied = true;
      await this.flushInboundCandidates();
      this.succeedNegotiation();
    } catch (error) {
      if (error !== stopped && !this.negotiationSettled) this.failNegotiation("browser_operation_failed");
    }
  }

  private async runJoiner(
    sendAnswer: NonNullable<WebRtcSignalingBoundary["sendSignalingAnswer"]>,
    offerEvent: OfferReceived,
  ): Promise<void> {
    try {
      this.requireCurrent();
      this.registerNegotiationHandlers();
      const handler = (event: RTCDataChannelEvent) => this.acceptRemoteChannel(event.channel);
      this.dataChannelHandler = handler;
      this.connection.addEventListener("datachannel", handler);
      await this.nativeOperation(() => this.connection.setRemoteDescription({ type: "offer", sdp: offerEvent.sdp }));
      this.remoteDescriptionApplied = true;
      await this.flushInboundCandidates();

      const answer = await this.nativeOperation(() => this.connection.createAnswer());
      if (answer.type !== "answer" || !answer.sdp) this.stopWith("browser_operation_failed");
      await this.nativeOperation(() => this.connection.setLocalDescription(answer));
      const localSdp = this.connection.localDescription?.sdp;
      const request = validateSessionSignalingRequest("SendAnswer", {
        sessionId: this.identityValue.sessionId,
        negotiationId: this.negotiationId,
        negotiationEpoch: this.identityValue.negotiationEpoch,
        sdp: localSdp,
      }, this.identityValue.sessionId);
      if (!request) this.stopWith("browser_operation_failed");

      this.requireCurrent();
      const outcome = await this.signalingOperation(() => sendAnswer(request, this.invokeOptions()));
      if (outcome.kind !== "accepted") {
        this.failNegotiation(outcome.kind === "failed" && outcome.ambiguous ? "relay_outcome_ambiguous" : "relay_rejected");
        return;
      }
      this.outboundCandidatesAccepted = true;
      await this.flushOutboundCandidates();
      this.succeedNegotiation();
    } catch (error) {
      if (error !== stopped && !this.negotiationSettled) this.failNegotiation("browser_operation_failed");
    }
  }

  private registerNegotiationHandlers(): void {
    this.requireCurrent();
    const iceHandler = (event: RTCPeerConnectionIceEvent) => {
      const candidate = event.candidate;
      if (candidate === null || this.negotiationSettled && !this.negotiationSucceeded) return;
      this.enqueueLocalCandidate(candidate);
    };
    this.iceCandidateHandler = iceHandler;
    this.connection.addEventListener("icecandidate", iceHandler);
    if (this.identityValue.role === "Creator") {
      const unexpectedChannelHandler = (event: RTCDataChannelEvent) => closeChannel(event.channel);
      this.dataChannelHandler = unexpectedChannelHandler;
      this.connection.addEventListener("datachannel", unexpectedChannelHandler);
    }
  }

  private acceptRemoteChannel(channel: RTCDataChannel): void {
    if (!this.isCurrent()) {
      closeChannel(channel);
      return;
    }
    if (channel === this.dataChannel) return;
    if (!isExpectedChannel(channel) || this.dataChannel !== null) {
      closeChannel(channel);
      return;
    }
    try { this.ownChannel(channel); }
    catch { closeChannel(channel); this.failNegotiation("browser_operation_failed"); }
  }

  private handleSignalingEvent(event: SessionSignalingEvent, sendAnswer: NonNullable<WebRtcSignalingBoundary["sendSignalingAnswer"]>): void {
    if (!this.isCurrent() || event.sessionId !== this.identityValue.sessionId) return;
    const parsed = parseSessionSignalingEvent(event.event, event, this.identityValue.sessionId);
    if (!parsed) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (parsed.event === "IceCandidateReceived") {
      this.receiveCandidate(parsed);
      return;
    }
    if (this.identityValue.role === "Creator" && parsed.event === "AnswerReceived") {
      this.receiveAnswer(parsed);
      return;
    }
    if (this.identityValue.role === "Joiner" && parsed.event === "OfferReceived") {
      this.receiveOffer(sendAnswer, parsed);
      return;
    }
    this.failNegotiation("unexpected_signal");
  }

  private receiveAnswer(answer: AnswerReceived): void {
    if (answer.negotiationId !== this.negotiationId || answer.negotiationEpoch !== this.identityValue.negotiationEpoch || !this.isExpectedRemote(answer.senderParticipantId)) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (this.receivedAnswer) {
      if (sameAnswer(this.receivedAnswer, answer)) return;
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    this.receivedAnswer = { ...answer };
    if (this.answerRelayAccepted) this.resolveAnswer(this.receivedAnswer);
  }

  private receiveOffer(sendAnswer: NonNullable<WebRtcSignalingBoundary["sendSignalingAnswer"]>, offer: OfferReceived): void {
    if (offer.senderParticipantId === this.identityValue.participantId) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (this.receivedOffer) {
      if (sameOffer(this.receivedOffer, offer)) return;
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (!isGuid(offer.negotiationId) || offer.negotiationId === zeroGuid ||
        (this.expectedReplacementNegotiationId !== null && offer.negotiationId !== this.expectedReplacementNegotiationId) ||
        offer.negotiationEpoch !== this.identityValue.negotiationEpoch ||
        (this.pendingCandidateNegotiationId !== null && this.pendingCandidateNegotiationId !== offer.negotiationId) ||
        !this.establishRemoteSender(offer.senderParticipantId)) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    this.negotiationId = offer.negotiationId;
    this.notifyNegotiationStarted(offer.negotiationId);
    this.pendingCandidateNegotiationId = offer.negotiationId;
    this.receivedOffer = { ...offer };
    void this.runJoiner(sendAnswer, this.receivedOffer);
  }

  private establishRemoteSender(senderParticipantId: string): boolean {
    if (!isGuid(senderParticipantId) || senderParticipantId === this.identityValue.participantId) return false;
    if (this.remoteSenderId !== null) return this.remoteSenderId === senderParticipantId;
    this.remoteSenderId = senderParticipantId;
    return true;
  }

  private notifyNegotiationStarted(negotiationId: string): void {
    try { this.callbacks.onNegotiationStarted?.(negotiationId, this.identityValue.negotiationEpoch); }
    catch { this.stopWith("obsolete"); }
  }

  private isExpectedRemote(senderParticipantId: string): boolean {
    return senderParticipantId !== this.identityValue.participantId &&
      this.establishRemoteSender(senderParticipantId);
  }

  private receiveCandidate(candidate: IceCandidateReceived): void {
    if (candidate.senderParticipantId === this.identityValue.participantId ||
        !isGuid(candidate.negotiationId) || candidate.negotiationId === zeroGuid || candidate.negotiationEpoch !== this.identityValue.negotiationEpoch) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (this.negotiationId !== null && candidate.negotiationId !== this.negotiationId) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (this.pendingCandidateNegotiationId !== null && candidate.negotiationId !== this.pendingCandidateNegotiationId) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    if (!this.establishRemoteSender(candidate.senderParticipantId)) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    this.pendingCandidateNegotiationId = candidate.negotiationId;
    const request = validateSessionSignalingRequest("SendIceCandidate", {
      sessionId: candidate.sessionId,
      negotiationId: candidate.negotiationId,
      negotiationEpoch: candidate.negotiationEpoch,
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    }, this.identityValue.sessionId);
    if (!request) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    const entry = this.createCandidateEntry(request, candidate.senderParticipantId);
    if (!entry) return;
    if (this.remoteDescriptionApplied) {
      this.inboundCandidates.push(entry);
      void this.flushInboundCandidates().catch(() => undefined);
    } else this.inboundCandidates.push(entry);
  }

  private enqueueLocalCandidate(candidate: RTCIceCandidate): void {
    if (!this.negotiationId || !this.sendIceCandidate) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    const request = validateSessionSignalingRequest("SendIceCandidate", {
      sessionId: this.identityValue.sessionId,
      negotiationId: this.negotiationId,
      negotiationEpoch: this.identityValue.negotiationEpoch,
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    }, this.identityValue.sessionId);
    if (!request) {
      this.failNegotiation("invalid_or_conflicting_signal");
      return;
    }
    const entry = this.createCandidateEntry(request, this.identityValue.participantId);
    if (!entry) return;
    this.outboundCandidates.push(entry);
    if (this.outboundCandidatesAccepted) void this.flushOutboundCandidates().catch(() => undefined);
  }

  private createCandidateEntry(request: IceCandidateRequest, senderParticipantId: string): CandidateQueueEntry | null {
    const identity = JSON.stringify([request.negotiationId, request.negotiationEpoch, senderParticipantId, request.candidate, request.sdpMid, request.sdpMLineIndex]);
    const identities = senderParticipantId === this.identityValue.participantId
      ? this.outboundCandidateIdentities : this.inboundCandidateIdentities;
    const order = senderParticipantId === this.identityValue.participantId
      ? this.outboundCandidateIdentityOrder : this.inboundCandidateIdentityOrder;
    if (identities.has(identity)) return null;
    const bytes = candidatePayloadBytes(request);
    if (this.retainedCandidateCount >= WEBRTC_CANDIDATE_QUEUE_MAX_COUNT ||
        this.retainedCandidateBytes + bytes > WEBRTC_CANDIDATE_QUEUE_MAX_BYTES) {
      this.failNegotiation("candidate_buffer_overflow");
      return null;
    }
    identities.add(identity);
    order.push(identity);
    while (order.length > WEBRTC_CANDIDATE_DEDUP_MAX_IDENTITIES) {
      const oldest = order.shift();
      if (oldest !== undefined) identities.delete(oldest);
    }
    this.retainedCandidateCount += 1;
    this.retainedCandidateBytes += bytes;
    return { request, bytes };
  }

  private releaseCandidate(entry: CandidateQueueEntry): void {
    this.retainedCandidateCount = Math.max(0, this.retainedCandidateCount - 1);
    this.retainedCandidateBytes = Math.max(0, this.retainedCandidateBytes - entry.bytes);
  }

  private flushOutboundCandidates(): Promise<void> {
    if (this.outboundCandidateDrain) return this.outboundCandidateDrain;
    const drain = (async () => {
      while (this.outboundCandidates.length > 0) {
        this.requireCurrent();
        const entry = this.outboundCandidates.shift();
        if (!entry) continue;
        try {
          const sendCandidate = this.sendIceCandidate;
          if (!sendCandidate) this.stopWith("signaling_unavailable");
          const outcome = await this.signalingOperation(() => sendCandidate(entry.request, this.invokeOptions()));
          if (outcome.kind !== "accepted") {
            this.failNegotiation(outcome.kind === "failed" && outcome.ambiguous ? "relay_outcome_ambiguous" : "relay_rejected");
            throw stopped;
          }
        } finally { this.releaseCandidate(entry); }
      }
    })();
    this.outboundCandidateDrain = drain;
    void drain.finally(() => {
      if (this.outboundCandidateDrain === drain) this.outboundCandidateDrain = null;
      if (this.outboundCandidatesAccepted && this.outboundCandidates.length > 0 && this.isCurrent())
        void this.flushOutboundCandidates().catch(() => undefined);
    }).catch(() => undefined);
    return drain;
  }

  private flushInboundCandidates(): Promise<void> {
    if (this.inboundCandidateDrain) return this.inboundCandidateDrain;
    if (!this.remoteDescriptionApplied) return Promise.resolve();
    const drain = (async () => {
      while (this.inboundCandidates.length > 0) {
        this.requireCurrent();
        const entry = this.inboundCandidates.shift();
        if (!entry) continue;
        try {
          await this.nativeOperation(() => this.connection.addIceCandidate({
            candidate: entry.request.candidate,
            sdpMid: entry.request.sdpMid,
            sdpMLineIndex: entry.request.sdpMLineIndex,
          }));
        } finally { this.releaseCandidate(entry); }
      }
    })();
    this.inboundCandidateDrain = drain;
    void drain.finally(() => {
      if (this.inboundCandidateDrain === drain) this.inboundCandidateDrain = null;
      if (this.remoteDescriptionApplied && this.inboundCandidates.length > 0 && this.isCurrent())
        void this.flushInboundCandidates().catch(() => undefined);
    }).catch(() => undefined);
    return drain;
  }

  private async nativeOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.requireCurrent();
    let pending: Promise<T>;
    try { pending = Promise.resolve(operation()); }
    catch { this.failNegotiation("browser_operation_failed"); throw stopped; }
    return this.raceOperation(pending, "browser_operation_failed", this.establishmentCompleted ? WEBRTC_SIGNALING_INVOCATION_CAP_MS : undefined);
  }

  private async signalingOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.requireCurrent();
    let pending: Promise<T>;
    try { pending = Promise.resolve(operation()); }
    catch { this.failNegotiation("relay_outcome_ambiguous"); throw stopped; }
    return this.raceOperation(pending, "relay_outcome_ambiguous", WEBRTC_SIGNALING_INVOCATION_CAP_MS);
  }

  private async raceOperation<T>(pending: Promise<T>, rejectionFailure: WebRtcNegotiationFailure, timeoutMs?: number): Promise<T> {
    const observed: Promise<OperationRace<T>> = pending.then(
      (value) => ({ kind: "value", value }),
      () => ({ kind: "error" }),
    );
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = timeoutMs === undefined
      ? new Promise<OperationRace<T>>(() => undefined)
      : new Promise<OperationRace<T>>((resolve) => { timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs); });
    try {
      const result = await Promise.race([observed, this.interruption.then(() => ({ kind: "stopped" as const })), timeout]);
      if (result.kind === "stopped") throw stopped;
      if (result.kind === "timeout") {
        this.failNegotiation("deadline_exceeded");
        throw stopped;
      }
      if (result.kind === "error") {
        this.failNegotiation(rejectionFailure);
        throw stopped;
      }
      this.requireCurrent();
      return result.value;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private waitForAnswer(): Promise<AnswerReceived> {
    if (this.receivedAnswer) return Promise.resolve(this.receivedAnswer);
    return new Promise((resolve) => { this.answerResolver = resolve; });
  }

  private resolveAnswer(answer: AnswerReceived): void {
    const resolver = this.answerResolver;
    this.answerResolver = null;
    resolver?.(answer);
  }

  private invokeOptions(): { signal?: AbortSignal; timeoutMs: number } {
    const timeoutMs = this.establishmentCompleted
      ? WEBRTC_SIGNALING_INVOCATION_CAP_MS
      : Math.min(WEBRTC_SIGNALING_INVOCATION_CAP_MS, Math.floor(this.budgetValue.remainingMs()));
    if (timeoutMs <= 0) {
      this.failNegotiation("deadline_exceeded");
      throw stopped;
    }
    return { signal: this.abortSignal, timeoutMs };
  }

  private requireCurrent(): void {
    const failure = this.currentFailure();
    if (failure) {
      this.failNegotiation(failure);
      throw stopped;
    }
  }

  private stopWith(failure: WebRtcNegotiationFailure): never {
    this.failNegotiation(failure);
    throw stopped;
  }

  private currentFailure(): WebRtcNegotiationFailure | null {
    if (this.disposed || this.abortSignal?.aborted) return "cancelled";
    if (activeOwners.get(this.ownerKey) !== this) return "obsolete";
    if (!this.establishmentCompleted && this.budgetValue.isExpired()) return "deadline_exceeded";
    if (this.interruptionDeadline !== null && this.clock.now() >= this.interruptionDeadline) return "deadline_exceeded";
    return null;
  }

  private isCurrent(): boolean {
    const failure = this.currentFailure();
    if (failure === "deadline_exceeded" && this.establishmentCompleted && this.interruptionDeadline !== null)
      this.expireInterruption();
    return failure === null;
  }

  private createNegotiationIdentifier(): string | { failure: "secure_random_unavailable" | "invalid_negotiation_id" } {
    let value: string;
    try {
      if (this.createNegotiationId) value = this.createNegotiationId();
      else {
        const cryptography = globalThis.crypto;
        if (!cryptography) return { failure: "secure_random_unavailable" };
        if (typeof cryptography.randomUUID === "function") value = cryptography.randomUUID();
        else {
          const bytes = cryptography.getRandomValues(new Uint8Array(16));
          bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
          bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
          const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
          value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        }
      }
    } catch { return { failure: "secure_random_unavailable" }; }
    return isGuid(value) && value !== zeroGuid ? value : { failure: "invalid_negotiation_id" };
  }

  private succeedNegotiation(): void {
    if (this.negotiationSettled || !this.negotiationId) return;
    const failure = this.currentFailure();
    if (failure) {
      this.failNegotiation(failure);
      return;
    }
    this.negotiationSucceeded = true;
    this.complete({ succeeded: true, negotiationId: this.negotiationId });
    this.evaluateReadiness();
  }

  private failNegotiation(failure: WebRtcNegotiationFailure): void {
    if (this.negotiationSettled && this.negotiationSucceeded) {
      this.dispose("failed");
      return;
    }
    if (this.negotiationSettled) return;
    this.complete({ succeeded: false, failure });
    this.dispose("failed");
  }

  private complete(result: WebRtcNegotiationResult): void {
    if (this.negotiationSettled) return;
    this.negotiationSettled = true;
    this.resolveNegotiation?.(result);
    this.resolveNegotiation = null;
  }

  private clearNegotiationResources(): void {
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.clearInterruptionDeadline();
    try { this.signalingUnsubscribe?.(); } catch { /* Teardown must continue. */ }
    this.signalingUnsubscribe = null;
    this.answerResolver = null;
    this.receivedAnswer = null;
    this.receivedOffer = null;
    this.inboundCandidates.length = 0;
    this.outboundCandidates.length = 0;
    this.retainedCandidateCount = 0;
    this.retainedCandidateBytes = 0;
    this.inboundCandidateIdentities.clear();
    this.inboundCandidateIdentityOrder.length = 0;
    this.outboundCandidateIdentities.clear();
    this.outboundCandidateIdentityOrder.length = 0;
    this.sendIceCandidate = null;
    if (this.dataChannelHandler) {
      try { this.connection.removeEventListener("datachannel", this.dataChannelHandler); } catch { /* Idempotent cleanup. */ }
      this.dataChannelHandler = null;
    }
    this.removeChannelStateHandler();
    if (this.iceCandidateHandler) {
      try { this.connection.removeEventListener("icecandidate", this.iceCandidateHandler); } catch { /* Idempotent cleanup. */ }
      this.iceCandidateHandler = null;
    }
  }

  private closeOwnedChannel(): void {
    this.dataChannelTransport?.dispose();
    this.dataChannelTransport = null;
    this.transferPortSource = null;
    this.transferPortValue = null;
    const channel = this.dataChannel;
    this.dataChannel = null;
    if (channel) closeChannel(channel);
  }

  private ownChannel(channel: RTCDataChannel): void {
    this.dataChannel = channel;
    this.dataChannelTransport = new DataChannelTransport({
      channel,
      sessionId: this.identityValue.sessionId,
      isCurrentGeneration: () => this.isCurrent() && this.dataChannel === channel && !this.disposed,
      getNegotiatedMaxMessageSize: () => this.connection.sctp?.maxMessageSize,
      authorizeTransfer: (transferId) => this.isTransferAuthorized(transferId),
      authorizeMessage: (transferId, message) => this.transferAuthorization?.allows(message) === true && this.isTransferAuthorized(transferId),
    });
    this.dataChannelStateHandler = () => this.observeDataChannelState(channel);
    this.dataChannelErrorHandler = () => {
      if (channel !== this.dataChannel || this.disposed) return;
      this.dataChannelStatusValue = "error";
      try { this.callbacks.onDataChannelStatus?.("error"); } catch { /* Observers cannot block cleanup. */ }
      if (!this.handleEstablishedTransportFailure("data_channel_failed")) this.failNegotiation("browser_operation_failed");
    };
    channel.addEventListener("statechange", this.dataChannelStateHandler);
    channel.addEventListener("open", this.dataChannelStateHandler);
    channel.addEventListener("closing", this.dataChannelStateHandler);
    channel.addEventListener("close", this.dataChannelStateHandler);
    channel.addEventListener("error", this.dataChannelErrorHandler);
    this.observeDataChannelState(channel);
  }

  private observeDataChannelState(channel: RTCDataChannel): void {
    if (this.disposed || channel !== this.dataChannel) return;
    const state = channel.readyState;
    const mapped: WebRtcDataChannelStatus = state === "open" ? "open" : state === "closing" ? "closing" : state === "closed" ? "closed" : "connecting";
    if (this.dataChannelStatusValue !== mapped) {
      this.dataChannelStatusValue = mapped;
      try { this.callbacks.onDataChannelStatus?.(mapped); } catch { /* Observers cannot block transport cleanup. */ }
    }
    if (mapped === "closing" || mapped === "closed") {
      this.evaluateReadiness();
      if (!this.handleEstablishedTransportFailure("data_channel_failed")) this.failNegotiation("browser_operation_failed");
      return;
    }
    this.evaluateReadiness();
  }

  private removeChannelStateHandler(): void {
    const channel = this.dataChannel;
    const handler = this.dataChannelStateHandler;
    const errorHandler = this.dataChannelErrorHandler;
    if (channel && handler) {
      try { channel.removeEventListener("statechange", handler); } catch { /* Idempotent teardown. */ }
      try { channel.removeEventListener("open", handler); } catch { /* Idempotent teardown. */ }
      try { channel.removeEventListener("closing", handler); } catch { /* Idempotent teardown. */ }
      try { channel.removeEventListener("close", handler); } catch { /* Idempotent teardown. */ }
    }
    if (channel && errorHandler) try { channel.removeEventListener("error", errorHandler); } catch { /* Idempotent teardown. */ }
    this.dataChannelStateHandler = null;
    this.dataChannelErrorHandler = null;
  }

  private evaluateReadiness(): void {
    if (this.disposed) return;
    if (!this.establishmentCompleted && this.budgetValue.isExpired()) {
      this.failNegotiation("deadline_exceeded");
      return;
    }
    if (this.interruptionDeadline !== null && this.clock.now() >= this.interruptionDeadline) {
      this.expireInterruption();
      return;
    }
    const ready = this.negotiationSucceeded && this.connection.connectionState === "connected" &&
      this.dataChannel?.readyState === "open" && activeOwners.get(this.ownerKey) === this && !this.abortSignal?.aborted;
    if (ready === this.localReady) return;
    this.localReady = ready;
    if (!ready) this.transferAuthorization = null;
    if (ready) {
      this.establishmentCompleted = true;
      if (this.deadlineTimer !== null) {
        clearTimeout(this.deadlineTimer);
        this.deadlineTimer = null;
      }
      this.clearInterruptionDeadline();
    }
    try { this.callbacks.onReadiness?.(ready); } catch { /* Observers cannot change native lifecycle. */ }
  }

  private startInterruptionDeadline(): void {
    if (!this.establishmentCompleted || this.interruptionDeadline !== null || this.disposed) return;
    if (this.callbacks.onEstablishedInterruption) this.reportEstablishedInterruption("connection_failed");
    this.interruptionDeadline = this.clock.now() + WEBRTC_LOCAL_INTERRUPTION_GRACE_MS;
    this.interruptionTimer = setTimeout(() => this.expireInterruption(), WEBRTC_LOCAL_INTERRUPTION_GRACE_MS);
  }

  private clearInterruptionDeadline(): void {
    if (this.interruptionTimer !== null) clearTimeout(this.interruptionTimer);
    this.interruptionTimer = null;
    this.interruptionDeadline = null;
  }

  private expireInterruption(): void {
    if (this.interruptionDeadline === null || this.disposed) return;
    const remaining = this.interruptionDeadline - this.clock.now();
    if (remaining > 0) {
      if (this.interruptionTimer !== null) clearTimeout(this.interruptionTimer);
      this.interruptionTimer = setTimeout(() => this.expireInterruption(), remaining);
      return;
    }
    this.interruptionDeadline = null;
    this.interruptionTimer = null;
    this.reportEstablishedInterruption("grace_expired");
  }

  private reportEstablishedInterruption(reason: "connection_failed" | "ice_failed" | "data_channel_failed" | "grace_expired"): void {
    if (this.disposed || !this.establishmentCompleted || !this.isCurrent()) return;
    if (!this.callbacks.onEstablishedInterruption) {
      this.failNegotiation(reason === "grace_expired" ? "deadline_exceeded" : "browser_operation_failed");
      return;
    }
    if (this.interruptionReported) return;
    this.interruptionReported = true;
    this.localReady = false;
    this.transferAuthorization = null;
    try { this.callbacks.onReadiness?.(false); } catch { /* Observers cannot affect native lifecycle. */ }
    try { this.callbacks.onEstablishedInterruption?.(reason); } catch { /* Observers cannot affect native lifecycle. */ }
  }

  private handleEstablishedTransportFailure(reason: "connection_failed" | "ice_failed" | "data_channel_failed"): boolean {
    if (this.disposed || !this.establishmentCompleted || !this.isCurrent() || !this.callbacks.onEstablishedInterruption) return false;
    this.reportEstablishedInterruption(reason);
    return true;
  }

  private publishState(): void {
    if (!this.initialized || this.disposed || activeOwners.get(this.ownerKey) !== this) return;
    const status = mapNativeState(this.connection.connectionState, this.connection.iceConnectionState);
    if (status === this.statusValue) {
      if (status === "temporarily_disconnected") this.startInterruptionDeadline();
      return;
    }
    this.statusValue = status;
    if (status === "temporarily_disconnected") this.startInterruptionDeadline();
    if (status === "failed" && this.establishmentCompleted) {
      this.reportEstablishedInterruption(this.connection.iceConnectionState === "failed" ? "ice_failed" : "connection_failed");
      return;
    }
    try { this.onStatus(status); } catch { /* A render-state observer cannot affect the peer connection. */ }
    this.evaluateReadiness();
    if (status === "failed") this.dispose("failed");
    else if (status === "closed") this.dispose("closed");
  }

  private get createNegotiationId(): (() => string) | undefined {
    return this.optionsCreateNegotiationId;
  }

  private readonly optionsCreateNegotiationId: (() => string) | undefined;
}

function isExpectedChannel(channel: RTCDataChannel): boolean {
  return channel.label === WEBRTC_DATA_CHANNEL_LABEL && channel.protocol === WEBRTC_DATA_CHANNEL_PROTOCOL &&
    channel.ordered && channel.maxRetransmits === null && channel.maxPacketLifeTime === null && channel.negotiated === false;
}

function closeChannel(channel: RTCDataChannel): void {
  try { channel.close(); } catch { /* Channel cleanup is best-effort. */ }
}

function sameOffer(left: OfferReceived, right: OfferReceived): boolean {
  return left.sessionId === right.sessionId && left.negotiationId === right.negotiationId && left.negotiationEpoch === right.negotiationEpoch &&
    left.senderParticipantId === right.senderParticipantId && left.sdp === right.sdp;
}

function sameAnswer(left: AnswerReceived, right: AnswerReceived): boolean {
  return left.sessionId === right.sessionId && left.negotiationId === right.negotiationId && left.negotiationEpoch === right.negotiationEpoch &&
    left.senderParticipantId === right.senderParticipantId && left.sdp === right.sdp;
}

function candidatePayloadBytes(request: IceCandidateRequest): number {
  return new TextEncoder().encode(JSON.stringify({
    candidate: request.candidate,
    sdpMid: request.sdpMid,
    sdpMLineIndex: request.sdpMLineIndex,
  })).byteLength;
}

function isGuid(value: string): boolean { return guidPattern.test(value); }

function isValidIdentity(identity: WebRtcSessionIdentity): boolean {
  return isGuid(identity.sessionId) && isGuid(identity.participantId) &&
    Number.isSafeInteger(identity.generation) && identity.generation >= 0 &&
    Number.isSafeInteger(identity.peerGeneration) && identity.peerGeneration >= 0 &&
    isCanonicalCounter(identity.negotiationEpoch) && isCanonicalCounter(identity.readinessGeneration) &&
    typeof identity.ownershipScope === "object" && identity.ownershipScope !== null &&
    (identity.role === "Creator" || identity.role === "Joiner");
}

function isCanonicalCounter(value: string): boolean {
  try { return /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER); } catch { return false; }
}

function mapNativeState(connection: RTCPeerConnectionState, ice: RTCIceConnectionState): WebRtcLocalStatus {
  if (connection === "failed" || ice === "failed") return "failed";
  if (connection === "closed" || ice === "closed") return "closed";
  if (connection === "connected") return "connected";
  if (connection === "disconnected" || ice === "disconnected") return "temporarily_disconnected";
  if (connection === "connecting" || ice === "checking") return "connecting";
  return "new";
}

function createBudget(startedAt: number, clock: WebRtcMonotonicClock): WebRtcNegotiationBudget {
  const deadlineAt = startedAt + WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS;
  return Object.freeze({
    startedAt,
    deadlineAt,
    remainingMs: () => Math.max(0, deadlineAt - clock.now()),
    isExpired: () => clock.now() >= deadlineAt,
  });
}
