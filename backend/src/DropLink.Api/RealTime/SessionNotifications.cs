using System.Text.Json.Serialization;

namespace DropLink.Api.RealTime;

public sealed record PairingRequestedNotification(Guid SessionId, Guid PendingParticipantId, long Revision);
public sealed record PairingApprovedNotification(Guid SessionId, Guid ParticipantId, string State, long Revision);
public sealed record PairingRejectedNotification(Guid SessionId, Guid ParticipantId, string Reason, string State, long Revision);
public sealed record PairingWithdrawnNotification(Guid SessionId, Guid ParticipantId, string State, long Revision);
public sealed record SessionStateChangedNotification(Guid SessionId, string State, long Revision);
public sealed record SessionTerminatedNotification(Guid SessionId, string State, long Revision);
public sealed record TransportStateChangedNotification(Guid SessionId, long Revision, string NegotiationEpoch,
    string ReadinessGeneration, string State, string? AuthorizedNegotiationInitiator);
public sealed record TransferRequestedNotification(Guid SessionId, Guid TransferId, long SessionRevision,
    long TransferRevision, string Kind, long DeclaredBytes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FileName,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MimeHint,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Utf16CodeUnits,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Utf8PayloadBytes);
public sealed record TransferStateChangedNotification(Guid SessionId, Guid TransferId, long SessionRevision,
    long TransferRevision, string State, string? ReasonCode, bool ReceiverReportedSuccess,
    bool SenderReportedSuccess, bool ReconciliationRequired = false, int CoalescedTransitionCount = 0);
public sealed record TransferProgressNotification(Guid SessionId, Guid TransferId, long SessionRevision,
    long TransferRevision, long ReceivedBytes, long DeclaredBytes);

public interface ISessionHubClient
{
    Task OfferReceived(SdpOfferReceived notification);
    Task AnswerReceived(SdpAnswerReceived notification);
    Task IceCandidateReceived(IceCandidateReceived notification);
    Task ReplacementPeerReady(ReplacementPeerReadyNotification notification);
    Task PairingRequested(PairingRequestedNotification notification);
    Task PairingApproved(PairingApprovedNotification notification);
    Task PairingRejected(PairingRejectedNotification notification);
    Task PairingWithdrawn(PairingWithdrawnNotification notification);
    Task SessionStateChanged(SessionStateChangedNotification notification);
    Task SessionTerminated(SessionTerminatedNotification notification);
    Task TransportStateChanged(TransportStateChangedNotification notification);
    Task TransferRequested(TransferRequestedNotification notification);
    Task TransferStateChanged(TransferStateChangedNotification notification);
    Task TransferProgress(TransferProgressNotification notification);
}
