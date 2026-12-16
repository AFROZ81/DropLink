namespace DropLink.Core.Sessions;

public enum SessionStatus { WaitingForPeer, AwaitingApproval, Connecting, Connected, Closed, Expired, Failed }
public enum ParticipantRole { Creator, Joiner }
public enum ParticipantPermission { Pending, Approved }
public enum SessionError { None, InvalidInput, NotFound, CapacityReached, CodeUnavailable, Unauthorized, InvalidState, Expired, Conflict }
public sealed record ParticipantSnapshot(Guid ParticipantId, ParticipantRole Role, ParticipantPermission Permission);
public sealed record AuthenticatedParticipant(Guid SessionId, Guid ParticipantId, ParticipantRole Role, ParticipantPermission Permission);
public sealed record SignalingParticipantContext(Guid SessionId, SessionStatus Status, DateTimeOffset? ConnectionDeadline, DateTimeOffset SignalingDeadline, AuthenticatedParticipant Sender, AuthenticatedParticipant Recipient);
public sealed record SessionSnapshot(Guid SessionId, SessionStatus Status, DateTimeOffset CreatedAt, DateTimeOffset PairingCodeExpiresAt, DateTimeOffset LastActivityAt, ParticipantSnapshot Creator, ParticipantSnapshot? Joiner, DateTimeOffset? ApprovalDeadline, DateTimeOffset? ConnectionDeadline, long Revision = 0);
public sealed record SessionCleanupEvent(SessionSnapshot Session, Guid? RemovedParticipantId, string Reason);
public sealed record IssuedParticipantCredential(Guid SessionId, Guid ParticipantId, string Credential, SessionSnapshot Session)
{
    public override string ToString() => $"{nameof(IssuedParticipantCredential)} {{ SessionId = {SessionId}, ParticipantId = {ParticipantId} }}";
}
public sealed record SessionOperationResult(SessionError Error, SessionSnapshot? Session = null, IssuedParticipantCredential? IssuedCredential = null, string? PairingCode = null, bool StateChanged = true)
{
    public bool Succeeded => Error == SessionError.None;
    public static SessionOperationResult Fail(SessionError error) => new(error, StateChanged: false);
    public override string ToString() => $"{nameof(SessionOperationResult)} {{ Error = {Error}, Succeeded = {Succeeded} }}";
}
public sealed record SessionOptions(TimeSpan PairingCodeLifetime, TimeSpan ApprovalLifetime, TimeSpan ConnectionLifetime, TimeSpan InactivityLifetime, int MaximumSessions, int CodeAttempts)
{
    // Capacity and retry counts are provisional engineering defaults, not validated production limits.
    // Upper bounds keep temporary-session lifecycle settings within operationally bounded periods.
    public static SessionOptions Default { get; } = new(TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15), 1000, 10);
    public void Validate()
    {
        if (PairingCodeLifetime <= TimeSpan.Zero || PairingCodeLifetime > TimeSpan.FromHours(1) ||
            ApprovalLifetime <= TimeSpan.Zero || ApprovalLifetime > TimeSpan.FromMinutes(10) ||
            ConnectionLifetime <= TimeSpan.Zero || ConnectionLifetime > TimeSpan.FromMinutes(10) ||
            InactivityLifetime <= TimeSpan.Zero || InactivityLifetime > TimeSpan.FromDays(1) ||
            MaximumSessions <= 0 || MaximumSessions > 10_000 || CodeAttempts <= 0 || CodeAttempts > 20)
            throw new ArgumentOutOfRangeException(nameof(SessionOptions), "Session durations must be positive and no longer than 1 hour for pairing, 10 minutes for approval or connection, and 1 day for inactivity; capacity and retry values must be within supported bounds.");
    }
}
