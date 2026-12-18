import { beforeEach, describe, expect, it, vi } from "vitest";
import { WEBRTC_CANDIDATE_QUEUE_MAX_BYTES, WEBRTC_CANDIDATE_QUEUE_MAX_COUNT, WEBRTC_LOCAL_INTERRUPTION_GRACE_MS, WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS, WEBRTC_SIGNALING_INVOCATION_CAP_MS, type WebRtcSessionIdentity, type WebRtcSignalingBoundary } from "../model/webrtcContracts";
import { WebRtcSessionController, type WebRtcPeerConnectionFactory } from "./webrtcSessionController";
import type { AnswerReceived, IceCandidateRequest, OfferReceived, SdpAnswerRequest, SdpOfferRequest, SessionSignalingEvent, SignalingInvocationOutcome } from "../../session/realtime/sessionRealtimeContracts";
import type { SessionSignalingConsumer } from "../../session/state/useSession";
import type { TransferAuthorizationCapability } from "../../transfer/state/transferCoordinator";
import type { TransferControlMessage } from "../../transfer/protocol/transferControlMessages";

let identity: WebRtcSessionIdentity = { sessionId: "11111111-1111-4111-8111-111111111111", participantId: "22222222-2222-4222-8222-222222222222", role: "Creator", generation: 3, ownershipScope: {} };
const auth = { status: "Connecting", permission: "Approved", signalRReady: true };

beforeEach(() => { identity = { ...identity, ownershipScope: {} }; });

class FakePeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: RTCSessionDescription | null = null;
  sctp: RTCSctpTransport | null = { maxMessageSize: 65_536 } as RTCSctpTransport;
  readonly steps: string[] = [];
  readonly handlers = new Map<string, Set<EventListener>>();
  readonly createdChannels: FakeDataChannel[] = [];
  close = vi.fn(() => { this.connectionState = "closed"; this.iceConnectionState = "closed"; });
  addEventListener = vi.fn((name: string, callback: EventListener) => { this.steps.push(`add:${name}`); const set = this.handlers.get(name) ?? new Set(); set.add(callback); this.handlers.set(name, set); });
  removeEventListener = vi.fn((name: string, callback: EventListener) => { this.steps.push(`remove:${name}`); this.handlers.get(name)?.delete(callback); });
  createDataChannel = vi.fn((label: string, init?: RTCDataChannelInit) => {
    this.steps.push("createDataChannel");
    const channel = new FakeDataChannel(label, init);
    this.createdChannels.push(channel);
    return channel.asNative();
  });
  createOffer = vi.fn(async () => { this.steps.push("createOffer"); return { type: "offer" as const, sdp: "v=0\r\n" }; });
  setLocalDescription = vi.fn(async (description?: RTCSessionDescriptionInit) => {
    this.steps.push(`setLocal:${description?.type ?? "undefined"}`);
    this.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
  });
  setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => { this.steps.push(`setRemote:${description.type}`); });
  addIceCandidate = vi.fn(async (candidate: RTCIceCandidateInit) => { this.steps.push(`addIce:${candidate.candidate ?? ""}`); });
  createAnswer = vi.fn(async () => { this.steps.push("createAnswer"); return { type: "answer" as const, sdp: "v=0\r\n" }; });
  emit(name: string) { for (const handler of this.handlers.get(name) ?? []) handler(new Event(name)); }
  emitDataChannel(channel: FakeDataChannel) {
    const event = new Event("datachannel");
    Object.defineProperty(event, "channel", { value: channel.asNative() });
    for (const handler of this.handlers.get("datachannel") ?? []) handler(event);
  }
  emitIceCandidate(candidate: RTCIceCandidate | null = candidateObject()) {
    const event = new Event("icecandidate");
    Object.defineProperty(event, "candidate", { value: candidate });
    for (const handler of this.handlers.get("icecandidate") ?? []) handler(event);
  }
  asNative() { return this as unknown as RTCPeerConnection; }
}

function candidateObject(candidate = "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: string | null = "0", sdpMLineIndex: number | null = 0): RTCIceCandidate {
  return { candidate, sdpMid, sdpMLineIndex } as RTCIceCandidate;
}

function remoteCandidate(overrides: Partial<Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>> = {}): Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }> {
  return { event: "IceCandidateReceived", sessionId: identity.sessionId, negotiationId, senderParticipantId: remoteParticipantId,
    candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0, ...overrides };
}

class FakeDataChannel {
  readonly label: string;
  readonly protocol: string;
  readonly ordered: boolean;
  readonly maxRetransmits: number | null;
  readonly maxPacketLifeTime: number | null;
  readonly negotiated: boolean;
  readyState: RTCDataChannelState = "connecting";
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: (string | ArrayBuffer)[] = [];
  send = vi.fn((data: string | ArrayBuffer) => { this.sent.push(data); });
  readonly handlers = new Map<string, Set<EventListener>>();
  close = vi.fn(() => { this.readyState = "closed"; });
  addEventListener = vi.fn((name: string, callback: EventListener) => { const set = this.handlers.get(name) ?? new Set(); set.add(callback); this.handlers.set(name, set); });
  removeEventListener = vi.fn((name: string, callback: EventListener) => { this.handlers.get(name)?.delete(callback); });
  constructor(label: string, init: RTCDataChannelInit = {}) {
    this.label = label;
    this.protocol = init.protocol ?? "";
    this.ordered = init.ordered ?? true;
    this.maxRetransmits = init.maxRetransmits ?? null;
    this.maxPacketLifeTime = init.maxPacketLifeTime ?? null;
    this.negotiated = init.negotiated ?? false;
  }
  setState(state: RTCDataChannelState) { this.readyState = state; for (const handler of this.handlers.get("statechange") ?? []) handler(new Event("statechange")); }
  emitError() { for (const handler of this.handlers.get("error") ?? []) handler(new Event("error")); }
  asNative() { return this as unknown as RTCDataChannel; }
}

function makeFactory(peer: FakePeerConnection, create = vi.fn()) : WebRtcPeerConnectionFactory {
  create.mockReturnValue({ created: true, connection: peer.asNative() });
  return { create };
}

let nextGeneration = 10;
function options(overrides: Record<string, unknown> = {}) {
  return { identity: { ...identity, generation: nextGeneration++, ownershipScope: {} }, authorization: auth, connectingObservedAt: 100, clock: { now: () => 101 }, callbacks: { onStatus: vi.fn() }, ...overrides };
}

const negotiationId = "33333333-3333-4333-8333-333333333333";
const remoteParticipantId = "44444444-4444-4444-8444-444444444444";
const offer: OfferReceived = { sessionId: identity.sessionId, negotiationId, senderParticipantId: remoteParticipantId, sdp: "v=0\r\n" };
const answer: AnswerReceived = { sessionId: identity.sessionId, negotiationId, senderParticipantId: remoteParticipantId, sdp: "v=0\r\n" };
const offerEvent: SessionSignalingEvent = { event: "OfferReceived", ...offer };
const answerEvent: SessionSignalingEvent = { event: "AnswerReceived", ...answer };

function makeSignaling(
  steps: string[] = [],
  onSubscribe?: (consumer: SessionSignalingConsumer) => void,
  offerOutcome: () => Promise<SignalingInvocationOutcome> = async () => ({ kind: "accepted" }),
  answerOutcome: () => Promise<SignalingInvocationOutcome> = async () => ({ kind: "accepted" }),
) {
  let currentConsumer: SessionSignalingConsumer | null = null;
  const signaling: WebRtcSignalingBoundary = {
    subscribeSignaling: vi.fn((consumer) => {
      steps.push("subscribe");
      currentConsumer = consumer;
      onSubscribe?.(consumer);
      return vi.fn(() => { steps.push("unsubscribe"); currentConsumer = null; });
    }),
    sendSignalingOffer: vi.fn(async (request, options) => {
      steps.push("sendOffer");
      sentOffers.push(request);
      expect(options?.timeoutMs).toBeLessThanOrEqual(10_000);
      return offerOutcome();
    }),
    sendSignalingAnswer: vi.fn(async (request, options) => {
      steps.push("sendAnswer");
      sentAnswers.push(request);
      expect(options?.timeoutMs).toBeLessThanOrEqual(10_000);
      return answerOutcome();
    }),
    sendSignalingIceCandidate: vi.fn(async (request: IceCandidateRequest, options) => {
      steps.push("sendIceCandidate");
      sentCandidates.push(request);
      expect(options?.timeoutMs).toBeLessThanOrEqual(10_000);
      return { kind: "accepted" } as const;
    }),
  };
  const sentOffers: SdpOfferRequest[] = [];
  const sentAnswers: SdpAnswerRequest[] = [];
  const sentCandidates: IceCandidateRequest[] = [];
  return {
    signaling,
    sentOffers,
    sentAnswers,
    sentCandidates,
    emit(event: SessionSignalingEvent) { currentConsumer?.onEvent(event); },
    consumer() { return currentConsumer; },
  };
}

function makeNegotiationController(
  role: "Creator" | "Joiner",
  peer: FakePeerConnection,
  overrides: Record<string, unknown> = {},
) {
  return WebRtcSessionController.create(options({
    identity: { ...identity, role, generation: nextGeneration++, ownershipScope: {} },
    createNegotiationId: () => negotiationId,
    ...overrides,
  }), makeFactory(peer));
}

describe("WebRtcSessionController", () => {
  it.each([
    [{ status: "WaitingForPeer", permission: "Approved", signalRReady: true }],
    [{ status: "AwaitingApproval", permission: "Pending", signalRReady: true }],
    [{ status: "Connecting", permission: "Pending", signalRReady: true }],
    [{ status: "Connecting", permission: "Approved", signalRReady: false }],
  ])("requires authoritative approval and signaling readiness", (authorization) => {
    const factory = { create: vi.fn(() => { throw new Error("must not construct"); }) } as unknown as WebRtcPeerConnectionFactory;
    expect(WebRtcSessionController.create(options({ authorization }), factory)).toEqual({ created: false, failure: "not_authorized" });
    expect(factory.create).not.toHaveBeenCalled();
  });

  it("owns one connection per identity and suppresses duplicate initialization", () => {
    const peer = new FakePeerConnection(); const factory = makeFactory(peer); const onStatus = vi.fn();
    const ownerIdentity = { ...identity, generation: nextGeneration++ };
    const first = WebRtcSessionController.create(options({ identity: ownerIdentity, callbacks: { onStatus } }), factory);
    const duplicate = WebRtcSessionController.create(options({ identity: ownerIdentity }), factory);
    expect(first.created).toBe(true);
    expect(duplicate).toEqual({ created: false, failure: "already_owned" });
    expect(factory.create).toHaveBeenCalledTimes(1);
    if (first.created) first.controller.dispose();
  });

  it("enforces role/state authorization through the owned channel after negotiation readiness", async () => {
    const peer = new FakePeerConnection(); const onReadiness = vi.fn();
    const created = makeNegotiationController("Creator", peer, { callbacks: { onStatus: vi.fn(), onReadiness } });
    if (!created.created) throw new Error("Expected controller creation");
    const signaling = makeSignaling(peer.steps); const negotiation = created.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    const channel = peer.createdChannels[0]; if (!channel) throw new Error("Expected creator DataChannel");
    peer.connectionState = "connected"; peer.emit("connectionstatechange"); channel.setState("open");
    signaling.emit(answerEvent); await expect(negotiation).resolves.toMatchObject({ succeeded: true });
    expect(created.controller.isLocallyReady).toBe(true);
    let valid = true;
    const capability: TransferAuthorizationCapability = { sessionId: identity.sessionId, transferId: "55555555-5555-4555-8555-555555555555",
      generation: created.controller.identity.generation, participantId: identity.participantId, role: "receiver", isValid: () => valid,
      allows: (message) => valid && message === "control:completion-ack" };
    created.controller.setTransferAuthorization(capability);
    const ack: TransferControlMessage = { v: 1, type: "completion-ack", sessionId: identity.sessionId, transferId: capability.transferId, chunkCount: 0, totalBytes: 0 };
    expect(await created.controller.sendTransferControl(ack)).toEqual({ sent: true });
    expect(await created.controller.sendTransferFrame({ sessionId: identity.sessionId, transferId: capability.transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) }))
      .toEqual({ sent: false, failure: "unauthorized" });
    valid = false;
    expect(await created.controller.sendTransferControl(ack)).toEqual({ sent: false, failure: "unauthorized" });
    expect(channel.sent).toHaveLength(1); created.controller.dispose();
  });

  it("binds ownership to the session generation and ignores obsolete generation callbacks", () => {
    const sessionIdentity = { ...identity, generation: nextGeneration++ };
    const oldPeer = new FakePeerConnection();
    const oldResult = WebRtcSessionController.create(options({ identity: sessionIdentity }), makeFactory(oldPeer));
    if (!oldResult.created) throw new Error("Expected initial generation creation");
    const obsoleteCallback = [...(oldPeer.handlers.get("connectionstatechange") ?? [])][0];
    expect(obsoleteCallback).toBeDefined();
    oldResult.controller.dispose();

    const replacementIdentity = { ...sessionIdentity, generation: sessionIdentity.generation + 1, ownershipScope: {} };
    const replacementStatus = vi.fn();
    const replacementPeer = new FakePeerConnection();
    const replacement = WebRtcSessionController.create(
      options({ identity: replacementIdentity, callbacks: { onStatus: replacementStatus } }),
      makeFactory(replacementPeer),
    );
    if (!replacement.created) throw new Error("Expected replacement generation creation");

    oldPeer.connectionState = "failed";
    obsoleteCallback?.(new Event("connectionstatechange"));
    expect(replacement.controller.status).toBe("new");
    expect(replacementStatus).not.toHaveBeenCalled();
    replacement.controller.dispose();
  });

  it("preserves the first Connecting observation and blocks initialization when its budget is exhausted", () => {
    const peer = new FakePeerConnection(); const factory = makeFactory(peer);
    expect(WebRtcSessionController.create(options({ connectingObservedAt: 100, clock: { now: () => 100 + WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS } }), factory))
      .toEqual({ created: false, failure: "budget_expired" });
    expect(factory.create).not.toHaveBeenCalled();
    const result = WebRtcSessionController.create(options({ connectingObservedAt: 100, clock: { now: () => 105 } }), factory);
    expect(result.created && result.controller.budget.startedAt).toBe(100);
    expect(result.created && result.controller.budget.remainingMs()).toBe(19_995);
    if (result.created) result.controller.dispose();
  });

  it("observes native states, distinguishes temporary disconnection and disposes on definitive failure", () => {
    const peer = new FakePeerConnection(); const onStatus = vi.fn();
    const result = WebRtcSessionController.create(options({ callbacks: { onStatus } }), makeFactory(peer));
    if (!result.created) throw new Error("Expected controller creation");
    peer.connectionState = "connecting"; peer.emit("connectionstatechange");
    peer.connectionState = "disconnected"; peer.emit("connectionstatechange");
    expect(onStatus).toHaveBeenCalledWith("connecting");
    expect(onStatus).toHaveBeenCalledWith("temporarily_disconnected");
    expect(result.controller.status).toBe("temporarily_disconnected");
    peer.connectionState = "failed"; peer.emit("connectionstatechange");
    expect(onStatus).toHaveBeenCalledWith("failed");
    expect(result.controller.status).toBe("failed");
    expect(result.controller.isDisposed).toBe(true);
    expect(WebRtcSessionController.create(options({ identity: result.controller.identity }), makeFactory(new FakePeerConnection())))
      .toEqual({ created: false, failure: "already_owned" });
  });

  it("removes handlers before idempotent disposal and ignores late callbacks", () => {
    const peer = new FakePeerConnection(); const onStatus = vi.fn();
    const result = WebRtcSessionController.create(options({ callbacks: { onStatus } }), makeFactory(peer));
    if (!result.created) throw new Error("Expected controller creation");
    const statusCount = onStatus.mock.calls.length;
    result.controller.dispose(); result.controller.dispose();
    expect(peer.removeEventListener).toHaveBeenCalledTimes(2);
    expect(peer.close).toHaveBeenCalledOnce();
    const callbacks = [...peer.handlers.values()].flatMap((handlers) => [...handlers]);
    expect(callbacks).toHaveLength(0);
    peer.connectionState = "connected"; peer.emit("connectionstatechange");
    expect(onStatus.mock.calls.length).toBe(statusCount + 1); // One explicit closed status only.
    expect(result.controller.status).toBe("closed");
    expect(WebRtcSessionController.create(options({ identity: result.controller.identity }), makeFactory(new FakePeerConnection())))
      .toEqual({ created: false, failure: "already_owned" });
  });

  it("cleans up immediately when its lifecycle signal is cancelled", () => {
    const peer = new FakePeerConnection(); const signal = new AbortController();
    const ownerIdentity = { ...identity, generation: nextGeneration++ };
    const result = WebRtcSessionController.create(options({ identity: ownerIdentity, signal: signal.signal }), makeFactory(peer));
    expect(result.created).toBe(true);
    signal.abort();
    expect(result.created && result.controller.isDisposed).toBe(true);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(WebRtcSessionController.create(options({ identity: ownerIdentity }), makeFactory(new FakePeerConnection())))
      .toEqual({ created: false, failure: "already_owned" });
  });

  it("performs one creator offer and applies only its matching answer in order", async () => {
    const peer = new FakePeerConnection();
    const controllerResult = makeNegotiationController("Creator", peer);
    if (!controllerResult.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controllerResult.controller.startInitialNegotiation(signaling.signaling);
    expect(controllerResult.controller.startInitialNegotiation(signaling.signaling)).toBe(run);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    expect(peer.steps.indexOf("createDataChannel")).toBeLessThan(peer.steps.indexOf("createOffer"));
    expect(peer.steps.indexOf("createOffer")).toBeLessThan(peer.steps.indexOf("setLocal:offer"));
    expect(peer.steps.indexOf("setLocal:offer")).toBeLessThan(peer.steps.indexOf("sendOffer"));
    expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledWith(
      { sessionId: identity.sessionId, negotiationId, sdp: "v=0\r\n" },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(peer.createDataChannel).toHaveBeenCalledWith("droplink-content-v1", { protocol: "droplink.v1", ordered: true });
    expect(peer.createdChannels[0]?.maxRetransmits).toBeNull();
    expect(peer.createdChannels[0]?.maxPacketLifeTime).toBeNull();
    expect(peer.steps).not.toContain("setRemote:answer");
    signaling.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(peer.steps.indexOf("sendOffer")).toBeLessThan(peer.steps.indexOf("setRemote:answer"));
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: answer.sdp });
    controllerResult.controller.dispose();
    expect(peer.createdChannels[0]?.close).toHaveBeenCalledOnce();
  });

  it("buffers an answer that arrives before SendOffer relay acceptance", async () => {
    const peer = new FakePeerConnection();
    const controllerResult = makeNegotiationController("Creator", peer);
    if (!controllerResult.created) throw new Error("Expected creator controller creation");
    let notify: ((event: SessionSignalingEvent) => void) | undefined;
    let acceptOffer!: (outcome: SignalingInvocationOutcome) => void;
    const outcome = new Promise<SignalingInvocationOutcome>((resolve) => { acceptOffer = resolve; });
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; }, () => {
      notify?.(answerEvent);
      notify?.(answerEvent);
      return outcome;
    });
    const run = controllerResult.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    acceptOffer({ kind: "accepted" });
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(peer.setRemoteDescription).toHaveBeenCalledOnce();
    controllerResult.controller.dispose();
  });

  it("fails closed on conflicting answers and ignores an unrelated session event", async () => {
    const peer = new FakePeerConnection();
    const controllerResult = makeNegotiationController("Creator", peer);
    if (!controllerResult.created) throw new Error("Expected creator controller creation");
    let notify: ((event: SessionSignalingEvent) => void) | undefined;
    let acceptOffer!: (outcome: SignalingInvocationOutcome) => void;
    const outcome = new Promise<SignalingInvocationOutcome>((resolve) => { acceptOffer = resolve; });
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; }, () => {
      notify?.({ ...answerEvent, sessionId: "55555555-5555-4555-8555-555555555555" });
      notify?.(answerEvent);
      notify?.({ ...answerEvent, sdp: "v=0\r\na=conflicting\r\n" });
      return outcome;
    });
    const run = controllerResult.controller.startInitialNegotiation(signaling.signaling);
    await expect(run).resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    acceptOffer({ kind: "accepted" });
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it.each([
    ["self-originated", { ...answerEvent, senderParticipantId: identity.participantId }],
    ["stale negotiation", { ...answerEvent, negotiationId: "77777777-7777-4777-8777-777777777777" }],
  ] as const)("rejects a %s answer", async (_caseName, invalidAnswer) => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    signaling.emit(invalidAnswer);
    await expect(run).resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("rejects a self-originated joiner offer", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent({ ...offerEvent, senderParticipantId: identity.participantId }));
    await expect(controller.controller.startInitialNegotiation(signaling.signaling))
      .resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(signaling.signaling.sendSignalingAnswer).not.toHaveBeenCalled();
  });

  it("runs joiner answer operations after installing the datachannel handler", async () => {
    const peer = new FakePeerConnection();
    const channel = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1", ordered: true });
    peer.setRemoteDescription.mockImplementation(async (description) => {
      peer.steps.push(`setRemote:${description.type}`);
      peer.emitDataChannel(channel);
    });
    const controllerResult = makeNegotiationController("Joiner", peer);
    if (!controllerResult.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent));
    const result = await controllerResult.controller.startInitialNegotiation(signaling.signaling);
    expect(result).toEqual({ succeeded: true, negotiationId });
    expect(peer.createDataChannel).not.toHaveBeenCalled();
    expect(peer.steps.indexOf("add:datachannel")).toBeLessThan(peer.steps.indexOf("setRemote:offer"));
    expect(peer.steps.indexOf("setRemote:offer")).toBeLessThan(peer.steps.indexOf("createAnswer"));
    expect(peer.steps.indexOf("createAnswer")).toBeLessThan(peer.steps.indexOf("setLocal:answer"));
    expect(peer.steps.indexOf("setLocal:answer")).toBeLessThan(peer.steps.indexOf("sendAnswer"));
    expect(signaling.signaling.sendSignalingAnswer).toHaveBeenCalledWith(
      { sessionId: identity.sessionId, negotiationId, sdp: "v=0\r\n" },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    controllerResult.controller.dispose();
    expect(channel.close).toHaveBeenCalledOnce();
  });

  it("rejects creator-only or joiner-only signaling and repeated negotiations", async () => {
    const joinerPeer = new FakePeerConnection();
    const joiner = makeNegotiationController("Joiner", joinerPeer);
    if (!joiner.created) throw new Error("Expected joiner controller creation");
    const joinerSignals = makeSignaling(joinerPeer.steps);
    const run = joiner.controller.startInitialNegotiation(joinerSignals.signaling);
    joinerSignals.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: false, failure: "unexpected_signal" });
    expect(joinerSignals.signaling.sendSignalingOffer).not.toHaveBeenCalled();
    expect(joinerSignals.signaling.sendSignalingAnswer).not.toHaveBeenCalled();
    expect(joiner.controller.startInitialNegotiation(joinerSignals.signaling)).toBe(run);

    const creatorPeer = new FakePeerConnection();
    const creator = makeNegotiationController("Creator", creatorPeer);
    if (!creator.created) throw new Error("Expected creator controller creation");
    const creatorSignals = makeSignaling(creatorPeer.steps, (consumer) => consumer.onEvent(offerEvent));
    const creatorRun = creator.controller.startInitialNegotiation(creatorSignals.signaling);
    await expect(creatorRun).resolves.toEqual({ succeeded: false, failure: "unexpected_signal" });
    expect(creatorSignals.signaling.sendSignalingAnswer).not.toHaveBeenCalled();
  });

  it("rejects an invalid generated negotiation ID before subscribing or creating a channel", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Creator", peer, { createNegotiationId: () => "00000000-0000-0000-0000-000000000000" });
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    await expect(controller.controller.startInitialNegotiation(signaling.signaling))
      .resolves.toEqual({ succeeded: false, failure: "invalid_negotiation_id" });
    expect(signaling.signaling.subscribeSignaling).not.toHaveBeenCalled();
    expect(peer.createDataChannel).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it.each(["setRemoteDescription", "createAnswer", "setLocalDescription"] as const)(
    "cleans up when joiner %s rejects",
    async (operation) => {
      const peer = new FakePeerConnection();
      peer[operation].mockRejectedValue(new Error("private browser diagnostic"));
      const controller = makeNegotiationController("Joiner", peer);
      if (!controller.created) throw new Error("Expected joiner controller creation");
      const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent));
      await expect(controller.controller.startInitialNegotiation(signaling.signaling))
        .resolves.toEqual({ succeeded: false, failure: "browser_operation_failed" });
      expect(signaling.signaling.sendSignalingAnswer).not.toHaveBeenCalled();
      expect(peer.close).toHaveBeenCalledOnce();
    },
  );

  it("cleans up when the creator cannot apply the remote answer", async () => {
    const peer = new FakePeerConnection();
    peer.setRemoteDescription.mockRejectedValue(new Error("private browser diagnostic"));
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    signaling.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: false, failure: "browser_operation_failed" });
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("ignores identical duplicate offers and rejects a conflicting offer from another sender", async () => {
    const peer = new FakePeerConnection();
    const controllerResult = makeNegotiationController("Joiner", peer);
    if (!controllerResult.created) throw new Error("Expected joiner controller creation");
    let notify: ((event: SessionSignalingEvent) => void) | undefined;
    let acceptAnswer!: (outcome: SignalingInvocationOutcome) => void;
    const outcome = new Promise<SignalingInvocationOutcome>((resolve) => { acceptAnswer = resolve; });
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; consumer.onEvent(offerEvent); }, async () => ({ kind: "accepted" }), () => outcome);
    const run = controllerResult.controller.startInitialNegotiation(signaling.signaling);
    notify?.(offerEvent);
    notify?.({ ...offerEvent, senderParticipantId: "66666666-6666-4666-8666-666666666666" });
    await expect(run).resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    acceptAnswer({ kind: "accepted" });
    expect(peer.createAnswer).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("cleans up on browser failures, relay rejection, and ambiguous delivery", async () => {
    const failedPeer = new FakePeerConnection();
    failedPeer.createOffer.mockRejectedValue(new Error("private diagnostic"));
    const failedController = makeNegotiationController("Creator", failedPeer);
    if (!failedController.created) throw new Error("Expected creator controller creation");
    const failedResult = await failedController.controller.startInitialNegotiation(makeSignaling().signaling);
    expect(failedResult).toEqual({ succeeded: false, failure: "browser_operation_failed" });
    expect(failedPeer.close).toHaveBeenCalledOnce();

    for (const outcome of [
      { kind: "rejected", errorCode: "signaling_invalid_state" },
      { kind: "failed", reason: "timeout", ambiguous: true },
    ] as const) {
      const peer = new FakePeerConnection();
      const controller = makeNegotiationController("Creator", peer);
      if (!controller.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps, undefined, async () => outcome);
      const result = await controller.controller.startInitialNegotiation(signaling.signaling);
      expect(result).toEqual({
        succeeded: false,
        failure: outcome.kind === "failed" ? "relay_outcome_ambiguous" : "relay_rejected",
      });
      expect(peer.close).toHaveBeenCalledOnce();
      expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce();
    }
  });

  it("closes unexpected and duplicate DataChannels without replacing the accepted channel", async () => {
    const peer = new FakePeerConnection();
    const accepted = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1" });
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent));
    peer.setRemoteDescription.mockImplementation(async () => peer.emitDataChannel(accepted));
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(accepted.binaryType).toBe("arraybuffer");
    expect(accepted.bufferedAmountLowThreshold).toBe(262_144);
    expect(accepted.handlers.get("message")?.size).toBe(1);
    const duplicate = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1" });
    const unexpected = new FakeDataChannel("other", { protocol: "droplink.v1" });
    const wrongProtocol = new FakeDataChannel("droplink-content-v1", { protocol: "wrong", ordered: true });
    const unordered = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1", ordered: false });
    const partiallyReliable = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1", maxRetransmits: 1 });
    const negotiatedOutOfBand = new FakeDataChannel("droplink-content-v1", { protocol: "droplink.v1", negotiated: true });
    peer.emitDataChannel(duplicate);
    peer.emitDataChannel(unexpected);
    peer.emitDataChannel(wrongProtocol);
    peer.emitDataChannel(unordered);
    peer.emitDataChannel(partiallyReliable);
    peer.emitDataChannel(negotiatedOutOfBand);
    expect(accepted.close).not.toHaveBeenCalled();
    expect(duplicate.close).toHaveBeenCalledOnce();
    expect(unexpected.close).toHaveBeenCalledOnce();
    expect(wrongProtocol.close).toHaveBeenCalledOnce();
    expect(unordered.close).toHaveBeenCalledOnce();
    expect(partiallyReliable.close).toHaveBeenCalledOnce();
    expect(negotiatedOutOfBand.close).toHaveBeenCalledOnce();
    controller.controller.dispose();
    expect(accepted.close).toHaveBeenCalledOnce();
    expect(accepted.handlers.get("message")?.size).toBe(0);
  });

  it("buffers local candidates from setLocalDescription until the offer is accepted, then flushes in order", async () => {
    const peer = new FakePeerConnection();
    const firstCandidate = candidateObject("candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host");
    const secondCandidate = candidateObject("candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host");
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.steps.push(`setLocal:${description?.type ?? "undefined"}`);
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      peer.emitIceCandidate(firstCandidate);
      peer.emitIceCandidate(secondCandidate);
    });
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    let acceptOffer!: (outcome: SignalingInvocationOutcome) => void;
    const offerOutcome = new Promise<SignalingInvocationOutcome>((resolve) => { acceptOffer = resolve; });
    const signaling = makeSignaling(peer.steps, undefined, () => offerOutcome);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    expect(signaling.signaling.sendSignalingIceCandidate).not.toHaveBeenCalled();
    acceptOffer({ kind: "accepted" });
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledTimes(2));
    expect(signaling.sentCandidates.map((item) => item.candidate)).toEqual([firstCandidate.candidate, secondCandidate.candidate]);
    signaling.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    controller.controller.dispose();
  });

  it("gates joiner candidates on answer relay acceptance and preserves empty end-of-candidates", async () => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      if (description?.type === "answer") {
        peer.emitIceCandidate(null);
        peer.emitIceCandidate(candidateObject(""));
      }
    });
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    let acceptAnswer!: (outcome: SignalingInvocationOutcome) => void;
    const answerOutcome = new Promise<SignalingInvocationOutcome>((resolve) => { acceptAnswer = resolve; });
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent), async () => ({ kind: "accepted" }), () => answerOutcome);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingAnswer).toHaveBeenCalledOnce());
    expect(signaling.signaling.sendSignalingIceCandidate).not.toHaveBeenCalled();
    acceptAnswer({ kind: "accepted" });
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce();
    expect(signaling.sentCandidates[0]).toMatchObject({ candidate: "", sdpMid: "0", sdpMLineIndex: 0 });
    controller.controller.dispose();
  });

  it("allows only one candidate relay invocation at a time", async () => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      peer.emitIceCandidate(candidateObject("candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host"));
      peer.emitIceCandidate(candidateObject("candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host"));
    });
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    let releaseFirst!: (outcome: SignalingInvocationOutcome) => void;
    let releaseSecond!: (outcome: SignalingInvocationOutcome) => void;
    signaling.signaling.sendSignalingIceCandidate = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce());
    releaseFirst({ kind: "accepted" });
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledTimes(2));
    releaseSecond({ kind: "accepted" });
    signaling.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    controller.controller.dispose();
  });

  it("buffers incoming candidates before the offer and applies them in order after remote description", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    let notify!: (event: SessionSignalingEvent) => void;
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; });
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    notify(remoteCandidate());
    notify(remoteCandidate({ candidate: "candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host" }));
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
    notify(offerEvent);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(peer.steps.indexOf("setRemote:offer")).toBeLessThan(peer.steps.indexOf("addIce:candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host"));
    expect(peer.addIceCandidate.mock.calls.map(([item]) => item.candidate)).toEqual([
      "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host",
      "candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host",
    ]);
    controller.controller.dispose();
  });

  it("preserves empty end-of-candidates entries and suppresses recent exact duplicates", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => {
      consumer.onEvent(remoteCandidate({ candidate: "" }));
      consumer.onEvent(remoteCandidate({ candidate: "" }));
      consumer.onEvent(offerEvent);
    });
    await expect(controller.controller.startInitialNegotiation(signaling.signaling))
      .resolves.toEqual({ succeeded: true, negotiationId });
    expect(peer.addIceCandidate).toHaveBeenCalledOnce();
    expect(peer.addIceCandidate).toHaveBeenCalledWith({ candidate: "", sdpMid: "0", sdpMLineIndex: 0 });
    controller.controller.dispose();
  });

  it("applies incoming candidates sequentially and does not overlap native operations", async () => {
    const peer = new FakePeerConnection();
    let releaseFirst!: () => void;
    peer.addIceCandidate.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    let notify!: (event: SessionSignalingEvent) => void;
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; consumer.onEvent(offerEvent); });
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalledOnce());
    notify(remoteCandidate());
    notify(remoteCandidate({ candidate: "candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host" }));
    await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledOnce());
    expect(peer.addIceCandidate).toHaveBeenCalledOnce();
    releaseFirst();
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    expect(peer.addIceCandidate).toHaveBeenCalledTimes(2);
    controller.controller.dispose();
  });

  it("fails safely when the collective inbound candidate count is exceeded", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    for (let index = 1; index <= WEBRTC_CANDIDATE_QUEUE_MAX_COUNT + 1; index += 1)
      signaling.emit(remoteCandidate({ candidate: `candidate:${index} 1 UDP 2122260223 192.0.2.1 5000 typ host` }));
    await expect(run).resolves.toEqual({ succeeded: false, failure: "candidate_buffer_overflow" });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
  });

  it("counts an in-flight outbound candidate against the shared inbound and outbound cap", async () => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      peer.emitIceCandidate();
    });
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    let notify!: (event: SessionSignalingEvent) => void;
    const signaling = makeSignaling(peer.steps, (consumer) => { notify = consumer.onEvent; });
    let releaseCandidate!: (outcome: SignalingInvocationOutcome) => void;
    signaling.signaling.sendSignalingIceCandidate = vi.fn(() => new Promise<SignalingInvocationOutcome>((resolve) => { releaseCandidate = resolve; }));
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce());
    for (let index = 1; index <= WEBRTC_CANDIDATE_QUEUE_MAX_COUNT; index += 1)
      notify(remoteCandidate({ candidate: `candidate:${index} 1 UDP 2122260223 192.0.2.1 5000 typ host` }));
    await expect(run).resolves.toEqual({ succeeded: false, failure: "candidate_buffer_overflow" });
    releaseCandidate({ kind: "accepted" });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce();
  });

  it("cleans up when cancellation interrupts candidate flushing", async () => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      peer.emitIceCandidate();
    });
    const signal = new AbortController();
    const controller = makeNegotiationController("Creator", peer, { signal: signal.signal });
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    let releaseCandidate!: (outcome: SignalingInvocationOutcome) => void;
    signaling.signaling.sendSignalingIceCandidate = vi.fn(() => new Promise<SignalingInvocationOutcome>((resolve) => { releaseCandidate = resolve; }));
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce());
    signal.abort();
    await expect(run).resolves.toEqual({ succeeded: false, failure: "cancelled" });
    releaseCandidate({ kind: "accepted" });
    expect(controller.controller.isDisposed).toBe(true);
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("keeps the original negotiation deadline despite candidate activity after SDP succeeds", async () => {
    vi.useFakeTimers();
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    signaling.emit(answerEvent);
    await expect(run).resolves.toEqual({ succeeded: true, negotiationId });
    await vi.advanceTimersByTimeAsync(10_000);
    peer.emitIceCandidate(candidateObject("candidate:8 1 UDP 2122260223 192.0.2.8 5008 typ host"));
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce());
    expect(controller.controller.isDisposed).toBe(false);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(controller.controller.isDisposed).toBe(true);
    expect(controller.controller.status).toBe("failed");
    vi.useRealTimers();
  });

  it.each([
    [{ kind: "rejected", errorCode: "signaling_rate_limited" }, "relay_rejected"],
    [{ kind: "failed", reason: "timeout", ambiguous: true }, "relay_outcome_ambiguous"],
  ] as const)("does not retry candidate relay failures and cleans up (%s)", async (candidateOutcome, expectedFailure) => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription.mockImplementation(async (description) => {
      peer.localDescription = description ? { type: description.type, sdp: description.sdp ?? null } as RTCSessionDescription : null;
      peer.emitIceCandidate();
    });
    const controller = makeNegotiationController("Creator", peer);
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    signaling.signaling.sendSignalingIceCandidate = vi.fn(async () => candidateOutcome);
    await expect(controller.controller.startInitialNegotiation(signaling.signaling))
      .resolves.toEqual({ succeeded: false, failure: expectedFailure });
    expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("cleans up when the browser rejects addIceCandidate", async () => {
    const peer = new FakePeerConnection();
    peer.addIceCandidate.mockRejectedValueOnce(new Error("synthetic browser rejection"));
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => {
      consumer.onEvent(remoteCandidate());
      consumer.onEvent(offerEvent);
    });
    await expect(controller.controller.startInitialNegotiation(signaling.signaling))
      .resolves.toEqual({ succeeded: false, failure: "browser_operation_failed" });
    expect(signaling.signaling.sendSignalingAnswer).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("fails before retaining candidates that exceed the collective UTF-8 payload budget", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    const largeCandidate = `candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host x ${"a".repeat(1_990)}`;
    const singleBytes = new TextEncoder().encode(JSON.stringify({ candidate: largeCandidate, sdpMid: "0", sdpMLineIndex: 0 })).byteLength;
    expect(singleBytes * 2).toBeLessThan(WEBRTC_CANDIDATE_QUEUE_MAX_BYTES);
    expect(singleBytes * 64).toBeGreaterThan(WEBRTC_CANDIDATE_QUEUE_MAX_BYTES);
    for (let index = 1; index <= 64; index += 1)
      signaling.emit(remoteCandidate({ candidate: largeCandidate.replace("candidate:1", `candidate:${index}`) }));
    await expect(run).resolves.toEqual({ succeeded: false, failure: "candidate_buffer_overflow" });
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("rejects mismatched sender or negotiation identities and ignores obsolete candidate callbacks", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent));
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    signaling.emit(remoteCandidate({ negotiationId: "77777777-7777-4777-8777-777777777777" }));
    await expect(run).resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
    controller.controller.dispose();
    signaling.emit(remoteCandidate());
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
  });

  it("rejects inbound ICE from a sender that conflicts with the offer sender", async () => {
    const peer = new FakePeerConnection();
    const controller = makeNegotiationController("Joiner", peer);
    if (!controller.created) throw new Error("Expected joiner controller creation");
    const signaling = makeSignaling(peer.steps, (consumer) => consumer.onEvent(offerEvent));
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    signaling.emit(remoteCandidate({ senderParticipantId: "66666666-6666-4666-8666-666666666666" }));
    await expect(run).resolves.toEqual({ succeeded: false, failure: "invalid_or_conflicting_signal" });
    expect(peer.addIceCandidate).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("ignores a signaling callback retained by a disposed generation", async () => {
    const oldPeer = new FakePeerConnection();
    const oldController = makeNegotiationController("Joiner", oldPeer);
    if (!oldController.created) throw new Error("Expected joiner controller creation");
    let staleConsumer: SessionSignalingConsumer | undefined;
    const oldSignaling = makeSignaling(oldPeer.steps, (consumer) => { staleConsumer = consumer; });
    const oldRun = oldController.controller.startInitialNegotiation(oldSignaling.signaling);
    oldController.controller.dispose();
    await expect(oldRun).resolves.toEqual({ succeeded: false, failure: "cancelled" });

    const replacementPeer = new FakePeerConnection();
    const replacement = makeNegotiationController("Joiner", replacementPeer);
    if (!replacement.created) throw new Error("Expected replacement controller creation");
    staleConsumer?.onEvent(offerEvent);
    expect(replacementPeer.setRemoteDescription).not.toHaveBeenCalled();
    expect(replacementPeer.createAnswer).not.toHaveBeenCalled();
    replacement.controller.dispose();
  });

  it("expires an unresolved native operation and ignores its late completion", async () => {
    vi.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      let completeOffer!: (description: { type: "offer"; sdp: string }) => void;
      peer.createOffer.mockImplementation(() => new Promise<{ type: "offer"; sdp: string }>((resolve) => { completeOffer = resolve; }));
      const controller = makeNegotiationController("Creator", peer);
      if (!controller.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = controller.controller.startInitialNegotiation(signaling.signaling);
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS);
      await expect(run).resolves.toEqual({ succeeded: false, failure: "deadline_exceeded" });
      completeOffer({ type: "offer", sdp: "v=0\r\n" });
      await Promise.resolve();
      expect(signaling.signaling.sendSignalingOffer).not.toHaveBeenCalled();
      expect(peer.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("cancels an unresolved native operation and ignores its late completion", async () => {
    const peer = new FakePeerConnection();
    let completeOffer!: (description: { type: "offer"; sdp: string }) => void;
    peer.createOffer.mockImplementation(() => new Promise<{ type: "offer"; sdp: string }>((resolve) => { completeOffer = resolve; }));
    const abortController = new AbortController();
    const controller = makeNegotiationController("Creator", peer, { signal: abortController.signal });
    if (!controller.created) throw new Error("Expected creator controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = controller.controller.startInitialNegotiation(signaling.signaling);
    abortController.abort();
    await expect(run).resolves.toEqual({ succeeded: false, failure: "cancelled" });
    completeOffer({ type: "offer", sdp: "v=0\r\n" });
    await Promise.resolve();
    expect(signaling.signaling.sendSignalingOffer).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it.each(["channel_first", "peer_first"] as const)("reports local readiness only after SDP, connected peer, and open channel (%s)", async (order) => {
    const peer = new FakePeerConnection();
    const onReadiness = vi.fn();
    const identity = { ...WebRtcSessionControllerIdentity(), generation: nextGeneration++, ownershipScope: {} };
    const created = WebRtcSessionController.create(options({ identity, callbacks: { onStatus: vi.fn(), onReadiness }, createNegotiationId: () => negotiationId }), makeFactory(peer));
    if (!created.created) throw new Error("Expected controller creation");
    const signaling = makeSignaling(peer.steps);
    const negotiation = created.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    const channel = peer.createdChannels[0];
    if (!channel) throw new Error("Expected creator DataChannel");
    if (order === "channel_first") channel.setState("open");
    else {
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
    }
    expect(onReadiness).not.toHaveBeenCalledWith(true);
    signaling.emit(answerEvent);
    await expect(negotiation).resolves.toEqual({ succeeded: true, negotiationId });
    if (order === "channel_first") {
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
    } else channel.setState("open");
    expect(onReadiness).toHaveBeenLastCalledWith(true);
    expect(created.controller.isLocallyReady).toBe(true);
    if (order === "channel_first") channel.setState("open");
    else peer.emit("connectionstatechange");
    expect(onReadiness.mock.calls.filter(([ready]) => ready)).toHaveLength(1);
    created.controller.dispose();
    expect(channel.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
  });

  it("observes an already-open channel and treats channel error as terminal", async () => {
    const peer = new FakePeerConnection();
    peer.createDataChannel.mockImplementation((label: string, init?: RTCDataChannelInit) => {
      const channel = new FakeDataChannel(label, init);
      channel.readyState = "open";
      peer.createdChannels.push(channel);
      return channel.asNative();
    });
    const onChannel = vi.fn();
    const created = WebRtcSessionController.create(options({ callbacks: { onStatus: vi.fn(), onDataChannelStatus: onChannel }, createNegotiationId: () => negotiationId }), makeFactory(peer));
    if (!created.created) throw new Error("Expected controller creation");
    const signaling = makeSignaling(peer.steps);
    const run = created.controller.startInitialNegotiation(signaling.signaling);
    await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
    expect(onChannel).toHaveBeenCalledWith("open");
    const channel = peer.createdChannels[0];
    if (!channel) throw new Error("Expected creator DataChannel");
    channel.emitError();
    await expect(run).resolves.toEqual({ succeeded: false, failure: "browser_operation_failed" });
    expect(created.controller.isDisposed).toBe(true);
    expect(channel.removeEventListener).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("unsubscribes immediately when a retained handoff fails synchronously during subscription", async () => {
    const peer = new FakePeerConnection();
    const created = makeNegotiationController("Joiner", peer);
    if (!created.created) throw new Error("Expected joiner controller creation");
    const unsubscribe = vi.fn();
    const signaling: WebRtcSignalingBoundary = {
      subscribeSignaling: vi.fn((consumer) => { consumer.onFailure("early_signaling_expired"); return unsubscribe; }),
      sendSignalingOffer: vi.fn(async () => ({ kind: "accepted" as const })),
      sendSignalingAnswer: vi.fn(async () => ({ kind: "accepted" as const })),
      sendSignalingIceCandidate: vi.fn(async () => ({ kind: "accepted" as const })),
    };
    await expect(created.controller.startInitialNegotiation(signaling)).resolves.toEqual({ succeeded: false, failure: "handoff_failed" });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("keeps establishment deadline until both readiness conditions, then allows bounded late ICE", async () => {
    vi.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      const controller = makeNegotiationController("Creator", peer);
      if (!controller.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = controller.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(controller.controller.isDisposed).toBe(false);
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS);
      expect(controller.controller.isLocallyReady).toBe(true);
      expect(controller.controller.isDisposed).toBe(false);
      peer.emitIceCandidate(candidateObject("candidate:late 1 UDP 1 192.0.2.1 5000 typ host"));
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingIceCandidate).toHaveBeenCalledOnce());
      expect(controller.controller.isDisposed).toBe(false);
      controller.controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("bounds a late native ICE operation after the establishment timer has stopped", async () => {
    vi.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      const controller = makeNegotiationController("Creator", peer);
      if (!controller.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = controller.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(controller.controller.isLocallyReady).toBe(true);

      peer.addIceCandidate.mockImplementation(() => new Promise<void>(() => undefined));
      signaling.emit(remoteCandidate());
      await vi.advanceTimersByTimeAsync(WEBRTC_SIGNALING_INVOCATION_CAP_MS);
      expect(controller.controller.isDisposed).toBe(true);
      expect(peer.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("latches establishment and accepts valid late ICE after the original budget during a temporary interruption", async () => {
    vi.useFakeTimers();
    try {
      let now = 101;
      const peer = new FakePeerConnection();
      const created = makeNegotiationController("Creator", peer, { clock: { now: () => now } });
      if (!created.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = created.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(created.controller.isLocallyReady).toBe(true);

      now += WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS + 1;
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_NEGOTIATION_BUDGET_MS + 1);
      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
      expect(created.controller.isLocallyReady).toBe(false);

      signaling.emit(remoteCandidate());
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledOnce());
      expect(created.controller.isDisposed).toBe(false);
      created.controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("cancels the fixed interruption deadline on passive recovery and starts a fresh deadline for a later interruption", async () => {
    vi.useFakeTimers();
    try {
      let now = 101;
      const peer = new FakePeerConnection();
      const created = makeNegotiationController("Creator", peer, { clock: { now: () => now } });
      if (!created.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = created.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(created.controller.isLocallyReady).toBe(true);

      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
      expect(created.controller.isLocallyReady).toBe(false);
      now += WEBRTC_LOCAL_INTERRUPTION_GRACE_MS - 1;
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_INTERRUPTION_GRACE_MS - 1);
      peer.emit("connectionstatechange");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(created.controller.isLocallyReady).toBe(true);
      now += WEBRTC_LOCAL_INTERRUPTION_GRACE_MS + 1;
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_INTERRUPTION_GRACE_MS + 1);
      expect(created.controller.isDisposed).toBe(false);

      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
      now += WEBRTC_LOCAL_INTERRUPTION_GRACE_MS;
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_INTERRUPTION_GRACE_MS);
      expect(created.controller.isDisposed).toBe(true);
      expect(peer.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("does not restore readiness after the interruption deadline even when its timer callback is delayed", async () => {
    vi.useFakeTimers();
    try {
      let now = 101;
      const peer = new FakePeerConnection();
      const onReadiness = vi.fn();
      const created = makeNegotiationController("Creator", peer, { clock: { now: () => now }, callbacks: { onStatus: vi.fn(), onReadiness } });
      if (!created.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = created.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(onReadiness).toHaveBeenLastCalledWith(true);

      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
      expect(onReadiness).toHaveBeenLastCalledWith(false);
      now += WEBRTC_LOCAL_INTERRUPTION_GRACE_MS;
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      expect(created.controller.isDisposed).toBe(true);
      expect(created.controller.isLocallyReady).toBe(false);
      expect(onReadiness.mock.calls.filter(([ready]) => ready)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("bounds unresolved native ICE work during the interruption grace period", async () => {
    vi.useFakeTimers();
    try {
      let now = 101;
      const peer = new FakePeerConnection();
      const created = makeNegotiationController("Creator", peer, { clock: { now: () => now } });
      if (!created.created) throw new Error("Expected creator controller creation");
      const signaling = makeSignaling(peer.steps);
      const run = created.controller.startInitialNegotiation(signaling.signaling);
      await vi.waitFor(() => expect(signaling.signaling.sendSignalingOffer).toHaveBeenCalledOnce());
      signaling.emit(answerEvent);
      await expect(run).resolves.toMatchObject({ succeeded: true });
      const channel = peer.createdChannels[0];
      if (!channel) throw new Error("Expected creator DataChannel");
      channel.setState("open");
      peer.connectionState = "connected";
      peer.emit("connectionstatechange");
      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
      peer.addIceCandidate.mockImplementation(() => new Promise<void>(() => undefined));
      signaling.emit(remoteCandidate());
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledOnce());
      now += WEBRTC_LOCAL_INTERRUPTION_GRACE_MS;
      await vi.advanceTimersByTimeAsync(WEBRTC_LOCAL_INTERRUPTION_GRACE_MS);
      expect(created.controller.isDisposed).toBe(true);
      expect(peer.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("retires generation scopes without retaining an unbounded strong registry", () => {
    const scopes = Array.from({ length: 128 }, () => ({}));
    for (let index = 0; index < scopes.length; index += 1) {
      const scope = scopes[index];
      if (!scope) throw new Error("Expected ownership scope");
      const peer = new FakePeerConnection();
      const created = WebRtcSessionController.create(options({ identity: { ...identity, generation: nextGeneration++, ownershipScope: scope } }), makeFactory(peer));
      expect(created.created).toBe(true);
      if (created.created) created.controller.dispose();
      expect(WebRtcSessionController.create(options({ identity: { ...identity, generation: nextGeneration++, ownershipScope: scope } }), makeFactory(new FakePeerConnection())))
        .toEqual({ created: false, failure: "already_owned" });
    }
    const replacement = WebRtcSessionController.create(options({ identity: { ...identity, generation: nextGeneration++, ownershipScope: {} } }), makeFactory(new FakePeerConnection()));
    expect(replacement.created).toBe(true);
    if (replacement.created) replacement.controller.dispose();
  });
});

function WebRtcSessionControllerIdentity(): WebRtcSessionIdentity { return { ...identity, ownershipScope: {} }; }
