using DropLink.Core.Sessions;
using System.Text.Json.Serialization;

namespace DropLink.Api.RealTime;

public sealed record SdpOfferRequest(
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid SessionId,
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid NegotiationId,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? NegotiationEpoch,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? Sdp);
public sealed record SdpAnswerRequest(
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid SessionId,
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid NegotiationId,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? NegotiationEpoch,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? Sdp);
public sealed record IceCandidateRequest(
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid SessionId,
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid NegotiationId,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? NegotiationEpoch,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? Candidate,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? SdpMid,
    [property: JsonConverter(typeof(StrictSignalRNullableInt32JsonConverter))] int? SdpMLineIndex);

public sealed record ReplacementPeerReadyRequest(
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid SessionId,
    [property: JsonConverter(typeof(StrictSignalRGuidJsonConverter))] Guid RecoveryCycleId,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? NegotiationEpoch,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? ReadinessGeneration,
    [property: JsonConverter(typeof(StrictSignalRStringJsonConverter))] string? NegotiationId);
public sealed record ReplacementPeerReadyNotification(Guid SessionId, Guid RecoveryCycleId,
    string NegotiationEpoch, string ReadinessGeneration, string NegotiationId);
public sealed record ReplacementPeerReadyResult(bool BothParticipantsReady, string? NegotiationId = null);

public sealed record SdpOfferReceived(Guid SessionId, Guid NegotiationId, string NegotiationEpoch, Guid SenderParticipantId, string Sdp);
public sealed record SdpAnswerReceived(Guid SessionId, Guid NegotiationId, string NegotiationEpoch, Guid SenderParticipantId, string Sdp);
public sealed record IceCandidateReceived(
    Guid SessionId,
    Guid NegotiationId,
    string NegotiationEpoch,
    Guid SenderParticipantId,
    string Candidate,
    string? SdpMid,
    int? SdpMLineIndex);
public sealed record SignalingInvocationResult(bool Succeeded, string? ErrorCode = null);

public sealed record SignalingParticipantIdentity(Guid SessionId, Guid ParticipantId, ParticipantRole Role);

public static class SignalingErrorCodes
{
    public const string Unauthorized = "signaling_unauthorized";
    public const string InvalidState = "signaling_invalid_state";
    public const string InvalidPayload = "invalid_signaling_payload";
    public const string PayloadTooLarge = "signaling_payload_too_large";
    public const string RateLimited = "signaling_rate_limited";
    public const string NegotiationConflict = "negotiation_conflict";
    public const string StaleNegotiation = "stale_negotiation";
    public const string DuplicateOffer = "duplicate_offer";
    public const string DuplicateAnswer = "duplicate_answer";
    public const string PeerUnavailable = "signaling_peer_unavailable";
    public const string CapacityReached = "signaling_capacity_reached";
}
