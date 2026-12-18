namespace DropLink.Core.Sessions;

public sealed class Session
{
    private readonly Guid _creatorParticipantId;
    private readonly Dictionary<Guid, AdmissionReplay> _admissionReplays = [];
    private SessionTransfer? _activeTransfer;
    private SessionTransfer? _recentTerminalTransfer;
    internal Session(Guid id, string code, DateTimeOffset now, SessionCredential creator, TimeSpan codeLifetime, TimeSpan absoluteLifetime)
    { Id = id; Code = code; CreatedAt = LastActivityAt = now; PairingCodeExpiresAt = now + codeLifetime; AbsoluteExpiresAt = now + absoluteLifetime; Creator = creator; _creatorParticipantId = creator.ParticipantId; Status = SessionStatus.WaitingForPeer; }
    internal string Code { get; private set; }
    internal SessionCredential? JoinerCredential { get; private set; }
    public Guid Id { get; }
    public DateTimeOffset CreatedAt { get; }
    public DateTimeOffset PairingCodeExpiresAt { get; }
    public DateTimeOffset AbsoluteExpiresAt { get; }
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
    internal SessionTransfer? Transfer => _activeTransfer ?? _recentTerminalTransfer;
    internal SessionTransfer? ActiveTransfer => _activeTransfer;
    internal SessionTransfer? RecentTerminalTransfer => _recentTerminalTransfer;
    internal bool HasActiveTransfer => _activeTransfer is { IsTerminal: false };
    internal long NextAdmissionSequence(Guid participantId) => _admissionReplays.TryGetValue(participantId, out var replay)
        ? replay.Sequence == long.MaxValue ? long.MaxValue : replay.Sequence + 1
        : 1;
    internal AdmissionReplay? AdmissionFor(Guid participantId) => _admissionReplays.GetValueOrDefault(participantId);
    internal void SaveAdmission(Guid participantId, AdmissionReplay replay) => _admissionReplays[participantId] = replay;
    internal SessionTransfer? FindTransfer(Guid transferId) =>
        _activeTransfer?.TransferId == transferId ? _activeTransfer :
        _recentTerminalTransfer?.TransferId == transferId ? _recentTerminalTransfer : null;
    internal void SetTransfer(SessionTransfer transfer)
    {
        if (transfer.IsTerminal) { _activeTransfer = null; _recentTerminalTransfer = transfer; }
        else _activeTransfer = transfer;
    }
    internal void RecordTransferMutation(SessionTransfer transfer)
    {
        if (transfer.IsTerminal)
        {
            if (_activeTransfer?.TransferId == transfer.TransferId) _activeTransfer = null;
            _recentTerminalTransfer = transfer;
        }
        else _activeTransfer = transfer;
    }
    internal void ClearTransfer(Guid transferId)
    {
        if (_recentTerminalTransfer?.TransferId == transferId) _recentTerminalTransfer = null;
    }
    internal void AdvanceTransferRevision(DateTimeOffset now, bool activity)
    {
        if (activity && !Terminal) LastActivityAt = now;
        if (!Terminal) Revision++;
    }
    public bool Terminal => Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed;
    internal void Reserve(Guid id, SessionCredential credential, DateTimeOffset now, TimeSpan timeout) { if (Terminal || Status != SessionStatus.WaitingForPeer || JoinerId is not null) throw new InvalidOperationException("Invalid reservation transition."); JoinerId = id; JoinerCredential = credential; ApprovalDeadline = now + timeout; Status = SessionStatus.AwaitingApproval; Touch(now); }
    internal void Withdraw(DateTimeOffset now) { if (Terminal || Status != SessionStatus.AwaitingApproval) throw new InvalidOperationException("Invalid withdrawal transition."); JoinerId = null; JoinerCredential = null; JoinerPermission = ParticipantPermission.Pending; ApprovalDeadline = null; Status = SessionStatus.WaitingForPeer; Touch(now); }
    internal void Approve(DateTimeOffset now, TimeSpan timeout) { if (Terminal || Status != SessionStatus.AwaitingApproval || JoinerId is null) throw new InvalidOperationException("Invalid approval transition."); JoinerPermission = ParticipantPermission.Approved; Code = string.Empty; ApprovalDeadline = null; ConnectionDeadline = now + timeout; Status = SessionStatus.Connecting; Touch(now); }
    internal bool HasReportedConnected(ParticipantRole role) => role == ParticipantRole.Creator ? CreatorReportedConnected : JoinerReportedConnected;
    internal bool ReportConnected(ParticipantRole role, DateTimeOffset now) { if (Terminal || Status != SessionStatus.Connecting || JoinerPermission != ParticipantPermission.Approved || HasReportedConnected(role)) return false; if (role == ParticipantRole.Creator) CreatorReportedConnected = true; else JoinerReportedConnected = true; Touch(now); if (CreatorReportedConnected && JoinerReportedConnected) { Status = SessionStatus.Connected; ConnectionDeadline = null; } return true; }
    internal TransferSnapshot? Terminate(SessionStatus status, DateTimeOffset now, TransferOptions? transferOptions = null)
    {
        if (status is not (SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed) || Terminal) return null;
        TransferSnapshot? failedTransfer = null;
        if (_activeTransfer is { IsTerminal: false } active)
        {
            failedTransfer = active.Fail("session_terminated", now, transferOptions);
            RecordTransferMutation(active);
        }
        Status = status; Code = string.Empty; Creator = null; JoinerCredential = null; LastActivityAt = now; Revision++;
        if (failedTransfer is not null) failedTransfer = failedTransfer with { SessionRevision = Revision };
        return failedTransfer;
    }
    internal void Touch(DateTimeOffset now) { if (!Terminal) { LastActivityAt = now; Revision++; } }
    public SessionSnapshot Snapshot() => new(Id, Status, CreatedAt, PairingCodeExpiresAt, LastActivityAt, new(_creatorParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved), JoinerId is { } id ? new(id, ParticipantRole.Joiner, JoinerPermission) : null, ApprovalDeadline, ConnectionDeadline, Revision);
}

internal sealed record AdmissionReplay(long Sequence, Guid OperationId, string Fingerprint, TransferError Result, Guid? TransferId);

internal sealed class SessionTransfer
{
    private readonly Dictionary<Guid, TransferOperationReplay> _lastOperations = [];
    internal SessionTransfer(Guid sessionId, Guid transferId, Guid senderId, Guid receiverId, TransferMetadata metadata,
        DateTimeOffset now, DateTimeOffset consentDeadline)
    {
        SessionId = sessionId; TransferId = transferId; SenderId = senderId; ReceiverId = receiverId;
        Metadata = metadata; CreatedAt = UpdatedAt = now; ConsentDeadline = consentDeadline; Status = TransferStatus.Requested; Revision = 1;
    }
    internal Guid SessionId { get; }
    internal Guid TransferId { get; }
    internal Guid SenderId { get; }
    internal Guid ReceiverId { get; }
    internal TransferMetadata Metadata { get; }
    internal TransferStatus Status { get; private set; }
    internal DateTimeOffset CreatedAt { get; }
    internal DateTimeOffset UpdatedAt { get; private set; }
    internal DateTimeOffset ConsentDeadline { get; }
    internal DateTimeOffset? AcceptedAt { get; private set; }
    internal DateTimeOffset? InactivityDeadline { get; private set; }
    internal DateTimeOffset? VerificationDeadline { get; private set; }
    internal DateTimeOffset? AcknowledgementDeadline { get; private set; }
    internal DateTimeOffset? ReconciliationDeadline { get; private set; }
    internal DateTimeOffset? RetainUntil { get; private set; }
    internal long ReceivedBytes { get; private set; }
    internal long Revision { get; private set; }
    internal string? TerminalReason { get; private set; }
    internal bool ReceiverReportedSuccess { get; private set; }
    internal bool SenderReportedSuccess { get; private set; }
    internal bool IsTerminal => Status is TransferStatus.Completed or TransferStatus.Rejected or TransferStatus.Cancelled or TransferStatus.Failed;
    internal DateTimeOffset? MaximumDeadline { get; private set; }
    internal TransferOperationReplay? LastOperation(Guid actorId) => _lastOperations.GetValueOrDefault(actorId);
    // Derived from the bounded latest-operation records; null means this actor exhausted Int64.
    internal long? NextOperationSequence(Guid actorId) => _lastOperations.TryGetValue(actorId, out var replay)
        ? replay.Sequence == long.MaxValue ? null : replay.Sequence + 1
        : 1;
    internal void SaveOperation(Guid actorId, TransferOperationReplay replay) => _lastOperations[actorId] = replay;
    internal void Accept(DateTimeOffset now, TransferOptions options)
    { Status = TransferStatus.Accepted; AcceptedAt = now; InactivityDeadline = now + options.InactivityLifetime; MaximumDeadline = now + options.MaximumTransferLifetime; Change(now); }
    internal void Start(DateTimeOffset now) { Status = TransferStatus.Transferring; Change(now); }
    internal void Progress(long bytes, DateTimeOffset now, TransferOptions options)
    { ReceivedBytes = bytes; InactivityDeadline = now + options.InactivityLifetime; Change(now); }
    internal void BeginVerification(DateTimeOffset now, TransferOptions options)
    { Status = TransferStatus.Verifying; VerificationDeadline = now + options.VerificationLifetime; InactivityDeadline = null; Change(now); }
    internal void ReportOutcome(Guid actorId, bool success, string? reason, DateTimeOffset now, TransferOptions options)
    {
        if (!success) { SetTerminal(TransferStatus.Failed, reason ?? "participant_reported_failure", now, options); return; }
        if (actorId == ReceiverId)
        {
            if (ReceiverReportedSuccess) return;
            ReceiverReportedSuccess = true;
            AcknowledgementDeadline = now + options.AcknowledgementLifetime;
        }
        else
        {
            if (SenderReportedSuccess) return;
            SenderReportedSuccess = true;
        }
        VerificationDeadline = null;
        if (ReceiverReportedSuccess && SenderReportedSuccess) SetTerminal(TransferStatus.Completed, null, now, options);
        else
        {
            ReconciliationDeadline ??= now + options.ReconciliationLifetime;
            Change(now);
        }
    }
    internal void Reject(DateTimeOffset now, TransferOptions options) => SetTerminal(TransferStatus.Rejected, "receiver_rejected", now, options);
    internal void Cancel(DateTimeOffset now, TransferOptions options) => SetTerminal(TransferStatus.Cancelled, "participant_cancelled", now, options);
    internal TransferSnapshot? Fail(string reason, DateTimeOffset now, TransferOptions? options = null)
    {
        if (IsTerminal) return null;
        SetTerminal(TransferStatus.Failed, reason, now, options ?? TransferOptions.Default);
        return Snapshot(0);
    }
    internal TransferSnapshot Expire(TransferStatus terminal, string reason, DateTimeOffset now, TransferOptions options)
    { SetTerminal(terminal, reason, now, options); return Snapshot(0); }
    internal TransferSnapshot Snapshot(long sessionRevision) => new(SessionId, TransferId, SenderId, ReceiverId, Metadata,
        Status, CreatedAt, UpdatedAt, ConsentDeadline, AcceptedAt, VerificationDeadline, AcknowledgementDeadline,
        ReconciliationDeadline, ReceivedBytes, Revision, sessionRevision, TerminalReason,
        ReceiverReportedSuccess, SenderReportedSuccess);
    private void SetTerminal(TransferStatus terminal, string? reason, DateTimeOffset now, TransferOptions options)
    { Status = terminal; TerminalReason = reason; InactivityDeadline = null; VerificationDeadline = null; AcknowledgementDeadline = null; ReconciliationDeadline = null; RetainUntil = now + options.TerminalRetention; Change(now); }
    private void Change(DateTimeOffset now) { UpdatedAt = now; Revision++; }
}

internal sealed record TransferOperationReplay(long Sequence, Guid OperationId, string Fingerprint, TransferError Result);
