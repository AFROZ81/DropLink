namespace DropLink.Core.Sessions;

public sealed class SessionCredential(Guid sessionId, Guid participantId, ParticipantRole role, string verifier)
{
    public Guid SessionId { get; } = sessionId;
    public Guid ParticipantId { get; } = participantId;
    public ParticipantRole Role { get; } = role;
    internal string Verifier { get; } = verifier;
    public override string ToString() => nameof(SessionCredential);
}

public interface ICredentialService
{
    IssuedCredential Issue(Guid sessionId, Guid participantId, ParticipantRole role);
    bool Verify(string? presented, SessionCredential stored);
}

public sealed record IssuedCredential(string RawCredential, SessionCredential StoredCredential)
{
    public override string ToString() => nameof(IssuedCredential);
}
