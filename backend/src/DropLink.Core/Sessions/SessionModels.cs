namespace DropLink.Core.Sessions;

public enum SessionStatus { WaitingForPeer, AwaitingApproval, Connecting, Connected, Closed, Expired, Failed }
public enum ParticipantRole { Creator, Joiner }
public enum ParticipantPermission { Pending, Approved }
public enum SessionError { None, InvalidInput, NotFound, CapacityReached, CodeUnavailable, Unauthorized, InvalidState, Expired, Conflict }
public sealed record ParticipantSnapshot(Guid ParticipantId, ParticipantRole Role, ParticipantPermission Permission);
public sealed record SessionSnapshot(Guid SessionId, SessionStatus Status, DateTimeOffset CreatedAt, DateTimeOffset PairingCodeExpiresAt, DateTimeOffset LastActivityAt, ParticipantSnapshot Creator, ParticipantSnapshot? Joiner, DateTimeOffset? ApprovalDeadline, DateTimeOffset? ConnectionDeadline);
public sealed record IssuedParticipantCredential(Guid SessionId, Guid ParticipantId, string Credential, SessionSnapshot Session)
{
    public override string ToString() => $"{nameof(IssuedParticipantCredential)} {{ SessionId = {SessionId}, ParticipantId = {ParticipantId} }}";
}
public sealed record SessionOperationResult(SessionError Error, SessionSnapshot? Session = null, IssuedParticipantCredential? IssuedCredential = null, string? PairingCode = null)
{
    public bool Succeeded => Error == SessionError.None;
    public static SessionOperationResult Fail(SessionError error) => new(error);
    public override string ToString() => $"{nameof(SessionOperationResult)} {{ Error = {Error}, Succeeded = {Succeeded} }}";
}
public sealed record SessionOptions(TimeSpan PairingCodeLifetime, TimeSpan ApprovalLifetime, TimeSpan ConnectionLifetime, TimeSpan InactivityLifetime, int MaximumSessions, int CodeAttempts)
{
    // Capacity and retry counts are provisional engineering defaults, not validated production limits.
    public static SessionOptions Default { get; } = new(TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15), 1000, 10);
    public void Validate()
    {
        var maximumDuration = TimeSpan.FromDays(3650);
        if (PairingCodeLifetime <= TimeSpan.Zero || PairingCodeLifetime > maximumDuration || ApprovalLifetime <= TimeSpan.Zero || ApprovalLifetime > maximumDuration || ConnectionLifetime <= TimeSpan.Zero || ConnectionLifetime > maximumDuration || InactivityLifetime <= TimeSpan.Zero || InactivityLifetime > maximumDuration || MaximumSessions <= 0 || MaximumSessions > 10_000 || CodeAttempts <= 0 || CodeAttempts > 20)
            throw new ArgumentOutOfRangeException(nameof(SessionOptions), "Session options are outside the supported positive ranges.");
    }
}
