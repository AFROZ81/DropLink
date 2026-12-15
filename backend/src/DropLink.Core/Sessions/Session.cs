namespace DropLink.Core.Sessions;

public sealed class Session
{
    private readonly Guid _creatorParticipantId;
    internal Session(Guid id, string code, DateTimeOffset now, SessionCredential creator, TimeSpan codeLifetime)
    { Id = id; Code = code; CreatedAt = LastActivityAt = now; PairingCodeExpiresAt = now + codeLifetime; Creator = creator; _creatorParticipantId = creator.ParticipantId; Status = SessionStatus.WaitingForPeer; }
    internal string Code { get; private set; }
    internal SessionCredential? JoinerCredential { get; private set; }
    public Guid Id { get; }
    public DateTimeOffset CreatedAt { get; }
    public DateTimeOffset PairingCodeExpiresAt { get; }
    public DateTimeOffset LastActivityAt { get; private set; }
    public long Revision { get; private set; }
    public SessionStatus Status { get; private set; }
    internal SessionCredential? Creator { get; private set; }
    public Guid? JoinerId { get; private set; }
    public ParticipantPermission JoinerPermission { get; private set; } = ParticipantPermission.Pending;
    public DateTimeOffset? ApprovalDeadline { get; private set; }
    public DateTimeOffset? ConnectionDeadline { get; private set; }
    internal bool CreatorReportedConnected { get; private set; }
    internal bool JoinerReportedConnected { get; private set; }
    public bool Terminal => Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed;
    internal void Reserve(Guid id, SessionCredential credential, DateTimeOffset now, TimeSpan timeout) { if (Terminal || Status != SessionStatus.WaitingForPeer || JoinerId is not null) throw new InvalidOperationException("Invalid reservation transition."); JoinerId = id; JoinerCredential = credential; ApprovalDeadline = now + timeout; Status = SessionStatus.AwaitingApproval; Touch(now); }
    internal void Withdraw(DateTimeOffset now) { if (Terminal || Status != SessionStatus.AwaitingApproval) throw new InvalidOperationException("Invalid withdrawal transition."); JoinerId = null; JoinerCredential = null; JoinerPermission = ParticipantPermission.Pending; ApprovalDeadline = null; Status = SessionStatus.WaitingForPeer; Touch(now); }
    internal void Approve(DateTimeOffset now, TimeSpan timeout) { if (Terminal || Status != SessionStatus.AwaitingApproval || JoinerId is null) throw new InvalidOperationException("Invalid approval transition."); JoinerPermission = ParticipantPermission.Approved; Code = string.Empty; ApprovalDeadline = null; ConnectionDeadline = now + timeout; Status = SessionStatus.Connecting; Touch(now); }
    internal bool HasReportedConnected(ParticipantRole role) => role == ParticipantRole.Creator ? CreatorReportedConnected : JoinerReportedConnected;
    internal bool ReportConnected(ParticipantRole role, DateTimeOffset now) { if (Terminal || Status != SessionStatus.Connecting || JoinerPermission != ParticipantPermission.Approved || HasReportedConnected(role)) return false; if (role == ParticipantRole.Creator) CreatorReportedConnected = true; else JoinerReportedConnected = true; Touch(now); if (CreatorReportedConnected && JoinerReportedConnected) { Status = SessionStatus.Connected; ConnectionDeadline = null; } return true; }
    internal void Terminate(SessionStatus status, DateTimeOffset now) { if (status is not (SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed) || Terminal) return; Status = status; Code = string.Empty; Creator = null; JoinerCredential = null; LastActivityAt = now; Revision++; }
    internal void Touch(DateTimeOffset now) { if (!Terminal) { LastActivityAt = now; Revision++; } }
    public SessionSnapshot Snapshot() => new(Id, Status, CreatedAt, PairingCodeExpiresAt, LastActivityAt, new(_creatorParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved), JoinerId is { } id ? new(id, ParticipantRole.Joiner, JoinerPermission) : null, ApprovalDeadline, ConnectionDeadline, Revision);
}
