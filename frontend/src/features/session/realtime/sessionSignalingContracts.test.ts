import { describe, expect, it } from "vitest";
import {
  parseSessionRealtimeNotification,
  parseSessionSignalingEvent,
  parseSignalingInvocationResult,
  signalingErrorCodes,
  validateSessionSignalingRequest,
} from "./sessionRealtimeContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const negotiationId = "22222222-2222-4222-8222-222222222222";
const senderParticipantId = "33333333-3333-4333-8333-333333333333";
const validCandidate = "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host";

describe("session signaling runtime contracts", () => {
  it("validates authoritative transport notifications as reconciliation hints", () => {
    const notification = { sessionId, revision: 8, negotiationEpoch: "2", readinessGeneration: "4", state: "Negotiating", authorizedNegotiationInitiator: "Creator" };
    expect(parseSessionRealtimeNotification("TransportStateChanged", notification, sessionId)).toEqual({ event: "TransportStateChanged", ...notification });
    for (const override of [{ negotiationEpoch: "02" }, { readinessGeneration: 0 }, { state: "Connected" }, { authorizedNegotiationInitiator: "Joiner" }])
      expect(parseSessionRealtimeNotification("TransportStateChanged", { ...notification, ...override }, sessionId)).toBeNull();
  });

  it("validates and normalizes SDP requests and events at the inclusive UTF-8 byte limit", () => {
    const sdp = `v=0\n${"a".repeat(16_384 - 4)}`;
    const multibyteSdp = `v=0\n${"😀".repeat((16_384 - 4) / 4)}`;
    const request = { sessionId, negotiationId, negotiationEpoch: "1", sdp, ignored: "not copied" };
    expect(validateSessionSignalingRequest("SendOffer", request, sessionId)).toEqual({ sessionId, negotiationId, negotiationEpoch: "1", sdp });
    expect(parseSessionSignalingEvent("OfferReceived", { ...request, senderParticipantId, ignored: true }, sessionId))
      .toEqual({ event: "OfferReceived", sessionId, negotiationId, negotiationEpoch: "1", senderParticipantId, sdp });
    expect(validateSessionSignalingRequest("SendOffer", { ...request, sdp: `${sdp}a` }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendOffer", { ...request, sdp: `v=0\n${"\n".repeat(16_380)}` }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendAnswer", { ...request, sdp: multibyteSdp }, sessionId)?.sdp).toBe(multibyteSdp);
    expect(validateSessionSignalingRequest("SendAnswer", { ...request, sdp: `${multibyteSdp}😀` }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendOffer", { ...request, sdp: "v=0\n\u0001" }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendOffer", { ...request, sdp: "v=0\n\ud800" }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendOffer", { ...request, sdp: "v=0\rnot-line-end" }, sessionId)).toBeNull();
  });

  it("validates ICE nullable fields, media identifiers and end-of-candidates", () => {
    const valid = { sessionId, negotiationId, negotiationEpoch: "1", candidate: validCandidate, sdpMid: null, sdpMLineIndex: 0 };
    expect(validateSessionSignalingRequest("SendIceCandidate", valid, sessionId)).toEqual(valid);
    expect(parseSessionSignalingEvent("IceCandidateReceived", { ...valid, senderParticipantId }, sessionId))
      .toMatchObject({ event: "IceCandidateReceived", candidate: validCandidate, sdpMid: null, sdpMLineIndex: 0 });
    const end = { sessionId, negotiationId, negotiationEpoch: "1", candidate: "", sdpMid: "0", sdpMLineIndex: null };
    expect(validateSessionSignalingRequest("SendIceCandidate", end, sessionId)).toEqual(end);
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...end, sdpMid: null }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, sdpMLineIndex: -1 }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, sdpMLineIndex: 2_147_483_648 }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, sdpMLineIndex: 1.2 }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, candidate: `${validCandidate}${"x".repeat(2_048)}` }, sessionId)).toBeNull();
    const exactCandidateLimit = `${validCandidate} x ${"a".repeat(2_048 - validCandidate.length - 3)}`;
    expect(new TextEncoder().encode(exactCandidateLimit).byteLength).toBe(2_048);
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, candidate: exactCandidateLimit }, sessionId)?.candidate).toBe(exactCandidateLimit);
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, candidate: `${exactCandidateLimit}a` }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, candidate: "candidate:broken" }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, sdpMid: "x".repeat(257) }, sessionId)).toBeNull();
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, sdpMid: "x".repeat(256) }, sessionId)?.sdpMid).toHaveLength(256);
    expect(validateSessionSignalingRequest("SendIceCandidate", { ...valid, candidate: `${validCandidate}\ud800` }, sessionId)).toBeNull();
  });

  it("requires a canonical authoritative epoch on every signaling direction", () => {
    const base = { sessionId, negotiationId, negotiationEpoch: "1", senderParticipantId, sdp: "v=0\n" };
    expect(parseSessionSignalingEvent("OfferReceived", base, sessionId)).toMatchObject({ negotiationEpoch: "1" });
    for (const negotiationEpoch of [undefined, "01", "0", "9007199254740992", 1]) {
      expect(parseSessionSignalingEvent("OfferReceived", { ...base, negotiationEpoch }, sessionId)).toBeNull();
      expect(validateSessionSignalingRequest("SendOffer", { sessionId, negotiationId, negotiationEpoch, sdp: "v=0\n" }, sessionId)).toBeNull();
    }
  });

  it("rejects empty or invalid identifiers, cross-session events and malformed event properties", () => {
    const offer = { sessionId, negotiationId, senderParticipantId, sdp: "v=0\n" };
    expect(parseSessionSignalingEvent("OfferReceived", { ...offer, sessionId: "00000000-0000-0000-0000-000000000000" }, sessionId)).toBeNull();
    expect(parseSessionSignalingEvent("OfferReceived", { ...offer, sessionId: "bad" }, sessionId)).toBeNull();
    expect(parseSessionSignalingEvent("OfferReceived", { ...offer, senderParticipantId: null }, sessionId)).toBeNull();
    expect(parseSessionSignalingEvent("OfferReceived", { ...offer, sessionId: "44444444-4444-4444-8444-444444444444" }, sessionId)).toBeNull();
    expect(parseSessionSignalingEvent("AnswerReceived", { ...offer, sdp: 1 }, sessionId)).toBeNull();
  });

  it("accepts only consistent invocation results and preserves recognized error codes", () => {
    expect(parseSignalingInvocationResult({ succeeded: true, errorCode: null })).toEqual({ kind: "accepted" });
    for (const errorCode of signalingErrorCodes)
      expect(parseSignalingInvocationResult({ succeeded: false, errorCode })).toEqual({ kind: "rejected", errorCode });
    expect(parseSignalingInvocationResult({ succeeded: false, errorCode: "server secret" }))
      .toEqual({ kind: "failed", reason: "malformed_result", ambiguous: true });
    expect(parseSignalingInvocationResult({ succeeded: true, errorCode: "signaling_invalid_state" }))
      .toEqual({ kind: "failed", reason: "malformed_result", ambiguous: true });
    expect(parseSignalingInvocationResult({ succeeded: false, errorCode: null }))
      .toEqual({ kind: "failed", reason: "malformed_result", ambiguous: true });
  });
});
