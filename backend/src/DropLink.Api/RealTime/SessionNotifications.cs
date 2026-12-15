namespace DropLink.Api.RealTime;

public sealed record PairingRequestedNotification(Guid SessionId, Guid PendingParticipantId, long Revision);
public sealed record PairingApprovedNotification(Guid SessionId, Guid ParticipantId, string State, long Revision);
public sealed record PairingRejectedNotification(Guid SessionId, Guid ParticipantId, string Reason, string State, long Revision);
public sealed record PairingWithdrawnNotification(Guid SessionId, Guid ParticipantId, string State, long Revision);
public sealed record SessionStateChangedNotification(Guid SessionId, string State, long Revision);
public sealed record SessionTerminatedNotification(Guid SessionId, string State, long Revision);

public interface ISessionHubClient
{
    Task OfferReceived(SdpOfferReceived notification);
    Task AnswerReceived(SdpAnswerReceived notification);
    Task IceCandidateReceived(IceCandidateReceived notification);
    Task PairingRequested(PairingRequestedNotification notification);
    Task PairingApproved(PairingApprovedNotification notification);
    Task PairingRejected(PairingRejectedNotification notification);
    Task PairingWithdrawn(PairingWithdrawnNotification notification);
    Task SessionStateChanged(SessionStateChangedNotification notification);
    Task SessionTerminated(SessionTerminatedNotification notification);
}
