namespace DropLink.Core.Sessions;

public sealed class Session
{
    private const long MaximumSafeClientCounter = 9_007_199_254_740_991;
    internal static readonly TimeSpan SignalRAbsenceLifetime = TimeSpan.FromHours(24);
    private readonly Guid _creatorParticipantId;
    private readonly HashSet<Guid> _signalRPresentParticipantIds = [];
    private readonly Dictionary<Guid, AdmissionReplay> _admissionReplays = [];
    private SessionTransfer? _activeTransfer;
    private SessionTransfer? _recentTerminalTransfer;
    private readonly Queue<DateTimeOffset> _recoveryCycleStarts = new();
    private RecoveryCycle? _recoveryCycle;
    private DateTimeOffset? _recoveryCooldownUntil;
    private readonly Dictionary<Guid, RecoveryOperationReplay> _recoveryOperationReplays = [];
    internal Session(Guid id, string code, DateTimeOffset now, SessionCredential creator, TimeSpan codeLifetime)
    { Id = id; Code = code; CreatedAt = LastActivityAt = now; PairingCodeExpiresAt = now + codeLifetime; Creator = creator; _creatorParticipantId = creator.ParticipantId; Status = SessionStatus.WaitingForPeer; }
    internal string Code { get; private set; }
    internal SessionCredential? JoinerCredential { get; private set; }
    public Guid Id { get; }
    public DateTimeOffset CreatedAt { get; }
    public DateTimeOffset PairingCodeExpiresAt { get; }
    public DateTimeOffset LastActivityAt { get; private set; }
    internal DateTimeOffset? SignalRAbsentSince { get; private set; }
    public long Revision { get; private set; }
    public SessionStatus Status { get; private set; }
    internal SessionCredential? Creator { get; private set; }
    public Guid? JoinerId { get; private set; }
    public ParticipantPermission JoinerPermission { get; private set; } = ParticipantPermission.Pending;
    public DateTimeOffset? ApprovalDeadline { get; private set; }
    public DateTimeOffset? ConnectionDeadline { get; private set; }
    internal bool CreatorReportedConnected { get; private set; }
    internal bool JoinerReportedConnected { get; private set; }
    public SessionTransportStatus TransportStatus { get; private set; } = SessionTransportStatus.Unavailable;
    public long NegotiationEpoch { get; private set; }
    public long ReadinessGeneration { get; private set; }
    public bool CreatorTransportReady { get; private set; }
    public bool JoinerTransportReady { get; private set; }
    private bool CreatorInitialTicketConsumed { get; set; }
    private bool JoinerInitialTicketConsumed { get; set; }
    internal RecoveryCycleSnapshot? RecoverySnapshot => _recoveryCycle?.Snapshot(_recoveryCooldownUntil);
    internal long? RecoveryCycleStartRevision => _recoveryCycle?.StartRevision;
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
    internal void Withdraw(DateTimeOffset now) { if (Terminal || Status != SessionStatus.AwaitingApproval) throw new InvalidOperationException("Invalid withdrawal transition."); if (JoinerId is { } joinerId) _signalRPresentParticipantIds.Remove(joinerId); JoinerId = null; JoinerCredential = null; JoinerPermission = ParticipantPermission.Pending; ApprovalDeadline = null; Status = SessionStatus.WaitingForPeer; SignalRAbsentSince = null; Touch(now); }
    internal void Approve(DateTimeOffset now, TimeSpan timeout) { if (Terminal || Status != SessionStatus.AwaitingApproval || JoinerId is null) throw new InvalidOperationException("Invalid approval transition."); JoinerPermission = ParticipantPermission.Approved; Code = string.Empty; ApprovalDeadline = null; ConnectionDeadline = now + timeout; Status = SessionStatus.Connecting; BeginInitialTransportNegotiation(); RefreshSignalRAbsence(now); Touch(now); }
    internal bool HasReportedConnected(ParticipantRole role) => role == ParticipantRole.Creator ? CreatorReportedConnected : JoinerReportedConnected;
    internal bool ReportConnected(ParticipantRole role, DateTimeOffset now) { if (Terminal || Status != SessionStatus.Connecting || JoinerPermission != ParticipantPermission.Approved || HasReportedConnected(role)) return false; if (role == ParticipantRole.Creator) { CreatorReportedConnected = true; CreatorTransportReady = true; } else { JoinerReportedConnected = true; JoinerTransportReady = true; } if (CreatorReportedConnected && JoinerReportedConnected) { Status = SessionStatus.Connected; ConnectionDeadline = null; TransportStatus = SessionTransportStatus.Ready; RefreshSignalRAbsence(now); } Touch(now); return true; }

    internal bool SetSignalRPresence(Guid participantId, bool connected, DateTimeOffset now)
    {
        if (Terminal || (participantId != _creatorParticipantId && participantId != JoinerId)) return false;
        var changed = connected ? _signalRPresentParticipantIds.Add(participantId) : _signalRPresentParticipantIds.Remove(participantId);
        if (changed) RefreshSignalRAbsence(now);
        return true;
    }

    private void RefreshSignalRAbsence(DateTimeOffset now)
    {
        if (Status != SessionStatus.Connected || JoinerPermission != ParticipantPermission.Approved)
        {
            SignalRAbsentSince = null;
            return;
        }

        var creatorPresent = _signalRPresentParticipantIds.Contains(_creatorParticipantId);
        var joinerPresent = JoinerId is { } joinerId && _signalRPresentParticipantIds.Contains(joinerId);
        if (creatorPresent || joinerPresent) SignalRAbsentSince = null;
        else SignalRAbsentSince ??= now;
    }

    internal bool ReportTransportReadiness(ParticipantRole role, long epoch, long generation)
    {
        if (role is not (ParticipantRole.Creator or ParticipantRole.Joiner) || Terminal || Status != SessionStatus.Connected || TransportStatus != SessionTransportStatus.Negotiating ||
            epoch != NegotiationEpoch || generation != ReadinessGeneration || (role == ParticipantRole.Joiner && JoinerPermission != ParticipantPermission.Approved)) return false;
        if (role == ParticipantRole.Creator)
        {
            if (CreatorTransportReady) return false;
            CreatorTransportReady = true;
        }
        else
        {
            if (JoinerTransportReady) return false;
            JoinerTransportReady = true;
        }
        if (CreatorTransportReady && JoinerTransportReady) TransportStatus = SessionTransportStatus.Ready;
        Revision++;
        return true;
    }

    internal bool ReportTransportLoss(long epoch, long generation)
    {
        if (Terminal || Status != SessionStatus.Connected || TransportStatus != SessionTransportStatus.Ready ||
            epoch != NegotiationEpoch || generation != ReadinessGeneration || ReadinessGeneration >= MaximumSafeClientCounter) return false;
        TransportStatus = SessionTransportStatus.Unavailable;
        ReadinessGeneration++;
        CreatorTransportReady = false;
        JoinerTransportReady = false;
        Revision++;
        return true;
    }

    internal bool BeginPassiveTransportRecovery(long epoch, long generation)
    {
        if (Terminal || Status != SessionStatus.Connected || TransportStatus != SessionTransportStatus.Unavailable ||
            epoch != NegotiationEpoch || generation != ReadinessGeneration) return false;
        TransportStatus = SessionTransportStatus.Negotiating;
        Revision++;
        return true;
    }

    internal bool BeginReplacementNegotiation()
    {
        if (Terminal || Status != SessionStatus.Connected || TransportStatus == SessionTransportStatus.Negotiating ||
            NegotiationEpoch >= MaximumSafeClientCounter || ReadinessGeneration >= MaximumSafeClientCounter) return false;
        NegotiationEpoch++;
        ReadinessGeneration++;
        CreatorTransportReady = false;
        JoinerTransportReady = false;
        TransportStatus = SessionTransportStatus.Negotiating;
        Revision++;
        return true;
    }

    internal bool FailTransport(long epoch, long generation)
    {
        if (Terminal || Status != SessionStatus.Connected || TransportStatus != SessionTransportStatus.Negotiating ||
            epoch != NegotiationEpoch || generation != ReadinessGeneration) return false;
        TransportStatus = SessionTransportStatus.Unavailable;
        CreatorTransportReady = false;
        JoinerTransportReady = false;
        Revision++;
        return true;
    }

    internal RecoveryOperationResult StartOrJoinRecovery(ParticipantRole role, RecoveryPurpose purpose, long expectedRevision, DateTimeOffset now, DateTimeOffset logicalDeadline)
    {
        ProcessRecoveryDeadline(now);
        if (Terminal || Status != SessionStatus.Connected || JoinerPermission != ParticipantPermission.Approved)
            return new(SessionError.InvalidState, Snapshot());
        if (role is not (ParticipantRole.Creator or ParticipantRole.Joiner)) return new(SessionError.Unauthorized, Snapshot());
        if (_recoveryCycle is { Status: RecoveryCycleStatus.Active } active)
        {
            if (active.Purpose == purpose && (expectedRevision == active.StartRevision || expectedRevision == Revision))
                return new(SessionError.None, Snapshot(), false);
            if (purpose != RecoveryPurpose.Transport || active.Purpose != RecoveryPurpose.SignalROnly ||
                TransportStatus == SessionTransportStatus.Ready || expectedRevision != Revision)
                return new(SessionError.Conflict, Snapshot());

            active.TransitionToTransport();
            Revision++;
            if (TransportStatus == SessionTransportStatus.Unavailable)
                BeginPassiveTransportRecovery(NegotiationEpoch, ReadinessGeneration);
            ProcessRecoveryDeadline(now);
            return new(SessionError.None, Snapshot(), false);
        }
        if (expectedRevision != Revision) return new(SessionError.Conflict, Snapshot());
        if (_recoveryCooldownUntil is { } cooldown && now < cooldown) return new(SessionError.Conflict, Snapshot());
        while (_recoveryCycleStarts.Count > 0 && now - _recoveryCycleStarts.Peek() >= TimeSpan.FromMinutes(5)) _recoveryCycleStarts.Dequeue();
        if (_recoveryCycleStarts.Count >= 3) return new(SessionError.Conflict, Snapshot());
        var cycleDeadline = now + TimeSpan.FromSeconds(120);
        var cycle = new RecoveryCycle(Guid.NewGuid(), purpose, now, cycleDeadline, Min(now + TimeSpan.FromSeconds(30), cycleDeadline), Revision);
        CompleteInitialTicketPhase();
        if (purpose == RecoveryPurpose.Transport && TransportStatus == SessionTransportStatus.Unavailable)
            BeginPassiveTransportRecovery(NegotiationEpoch, ReadinessGeneration);
        _recoveryCycle = cycle;
        _recoveryCycleStarts.Enqueue(now);
        _recoveryCooldownUntil = null;
        Revision++;
        return new(SessionError.None, Snapshot(), true);
    }

    internal bool RequestReplacement(ParticipantRole role, Guid cycleId, long epoch, long generation, DateTimeOffset now)
    {
        ProcessRecoveryDeadline(now);
        if (Terminal || Status != SessionStatus.Connected || role is not (ParticipantRole.Creator or ParticipantRole.Joiner) ||
            _recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || cycle.Id != cycleId || now >= cycle.DeadlineAt ||
            cycle.Purpose != RecoveryPurpose.Transport || now < cycle.PassiveDeadlineAt || cycle.ReplacementUsed || TransportStatus == SessionTransportStatus.Ready || epoch != NegotiationEpoch || generation != ReadinessGeneration) return false;
        if (!BeginReplacementNegotiation()) return false;
        cycle.UseReplacement(Min(now + TimeSpan.FromSeconds(30), cycle.DeadlineAt));
        Revision++;
        return true;
    }

    internal (bool Changed, TransferSnapshot? InterruptedTransfer) ReportRecoveryTransportLoss(Guid cycleId, long epoch, long generation,
        DateTimeOffset now, TransferOptions transferOptions)
    {
        if (Terminal || _recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || cycle.Id != cycleId ||
            !ReportTransportLoss(epoch, generation)) return (false, null);
        if (cycle.Purpose == RecoveryPurpose.SignalROnly) cycle.TransitionToTransport();
        if (cycle.Purpose != RecoveryPurpose.Transport) return (false, null);
        if (!BeginPassiveTransportRecovery(NegotiationEpoch, ReadinessGeneration)) return (false, null);
        if (_activeTransfer is not { IsTerminal: false } transfer || transfer.Status == TransferStatus.Requested ||
            transfer.Status == TransferStatus.Verifying && transfer.HasSuccessfulOutcome)
            return (true, null);

        transfer.Fail("transport_interrupted", now, transferOptions);
        AdvanceTransferRevision(now, activity: false);
        RecordTransferMutation(transfer);
        return (true, transfer.Snapshot(Revision));
    }

    internal (bool Authorized, bool Changed) SettleSignalRRecoveryConnection(Guid cycleId, bool bothApprovedParticipantsConnected, DateTimeOffset now)
    {
        ProcessRecoveryDeadline(now);
        if (Terminal || Status != SessionStatus.Connected || JoinerPermission != ParticipantPermission.Approved ||
            _recoveryCycle is not { } cycle || cycle.Id != cycleId)
            return (false, false);
        if (cycle.Status == RecoveryCycleStatus.Completed) return (true, false);
        if (cycle.Status != RecoveryCycleStatus.Active || now >= cycle.DeadlineAt) return (false, false);
        if (cycle.Purpose == RecoveryPurpose.Transport) return (true, false);
        if (cycle.Purpose != RecoveryPurpose.SignalROnly) return (false, false);

        if (TransportStatus != SessionTransportStatus.Ready)
        {
            cycle.TransitionToTransport();
            Revision++;
            if (TransportStatus == SessionTransportStatus.Unavailable)
                BeginPassiveTransportRecovery(NegotiationEpoch, ReadinessGeneration);
            ProcessRecoveryDeadline(now);
            return (true, true);
        }

        if (!bothApprovedParticipantsConnected) return (true, false);
        FinishRecoveryCycle(RecoveryCycleStatus.Completed, now);
        return (true, true);
    }

    internal bool ReportRecoveryReadiness(ParticipantRole role, Guid cycleId, long epoch, long generation, DateTimeOffset now)
    {
        ProcessRecoveryDeadline(now);
        if (Terminal || _recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || cycle.Id != cycleId || now >= cycle.DeadlineAt) return false;
        if (!ReportTransportReadiness(role, epoch, generation)) return false;
        if (TransportStatus == SessionTransportStatus.Ready) FinishRecoveryCycle(RecoveryCycleStatus.Completed, now);
        return true;
    }

    internal bool ExhaustRecovery(Guid cycleId, DateTimeOffset now)
    {
        ProcessRecoveryDeadline(now);
        if (_recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || cycle.Id != cycleId) return false;
        FinishRecoveryCycle(RecoveryCycleStatus.Exhausted, now);
        return true;
    }

    internal bool IssueRecoveryTicketBudget(ParticipantRole role, Guid cycleId, DateTimeOffset now)
    {
        ProcessRecoveryDeadline(now);
        if (Terminal || _recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || cycle.Id != cycleId || now >= cycle.DeadlineAt) return false;
        if (!cycle.TryIssue(role)) return false;
        Revision++;
        return true;
    }

    internal bool HasConsumedInitialTicket(ParticipantRole role) =>
        role == ParticipantRole.Creator ? CreatorInitialTicketConsumed : JoinerInitialTicketConsumed;

    internal bool TryConsumeInitialTicket(ParticipantRole role)
    {
        if (role is not (ParticipantRole.Creator or ParticipantRole.Joiner) || Terminal) return false;
        if (Status == SessionStatus.Connected && HasConsumedInitialTicket(role)) return false;
        if (role == ParticipantRole.Creator) CreatorInitialTicketConsumed = true;
        else JoinerInitialTicketConsumed = true;
        return true;
    }

    internal void CompleteInitialTicketPhase()
    {
        CreatorInitialTicketConsumed = true;
        JoinerInitialTicketConsumed = true;
    }

    internal bool CanStartRecovery(DateTimeOffset now)
    {
        if (Terminal || Status != SessionStatus.Connected || JoinerPermission != ParticipantPermission.Approved ||
            _recoveryCycle is { Status: RecoveryCycleStatus.Active } || _recoveryCooldownUntil is { } cooldown && now < cooldown)
            return false;
        return _recoveryCycleStarts.Count(startedAt => now < startedAt + TimeSpan.FromMinutes(5)) < 3;
    }

    internal void PruneRecoveryOperationReplays(DateTimeOffset now)
    {
        foreach (var requestId in _recoveryOperationReplays.Where(entry => entry.Value.ExpiresAt <= now).Select(entry => entry.Key).ToArray())
            _recoveryOperationReplays.Remove(requestId);
    }

    internal RecoveryOperationReplay? FindRecoveryOperationReplay(Guid requestId) => _recoveryOperationReplays.GetValueOrDefault(requestId);

    internal bool CanSaveRecoveryOperationReplay => _recoveryOperationReplays.Count < 64;

    internal bool TrySaveRecoveryOperationReplay(Guid requestId, Guid participantId, RecoveryOperationCommand command, SessionError error, DateTimeOffset now)
    {
        if (_recoveryOperationReplays.ContainsKey(requestId) || _recoveryOperationReplays.Count >= 64) return false;
        _recoveryOperationReplays.Add(requestId, new(participantId, command, error, now + TimeSpan.FromMinutes(5)));
        return true;
    }

    internal bool ProcessRecoveryDeadline(DateTimeOffset now)
    {
        if (_recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle) return false;
        if (now >= cycle.DeadlineAt || cycle.ReplacementDeadlineAt is { } replacementDeadline && now >= replacementDeadline)
        {
            FinishRecoveryCycle(RecoveryCycleStatus.Exhausted, now);
            return true;
        }
        if (cycle.Purpose == RecoveryPurpose.Transport && !cycle.PassiveExpired && !cycle.ReplacementUsed && now >= cycle.PassiveDeadlineAt)
        {
            if (TransportStatus == SessionTransportStatus.Negotiating) FailTransport(NegotiationEpoch, ReadinessGeneration);
            cycle.MarkPassiveExpired();
            Revision++;
            return true;
        }
        return false;
    }

    internal void FinishRecoveryCycle(RecoveryCycleStatus status, DateTimeOffset now)
    {
        if (_recoveryCycle is not { Status: RecoveryCycleStatus.Active } cycle || status == RecoveryCycleStatus.Active) return;
        if (status == RecoveryCycleStatus.Exhausted && TransportStatus == SessionTransportStatus.Negotiating)
            FailTransport(NegotiationEpoch, ReadinessGeneration);
        cycle.SetStatus(status);
        _recoveryCooldownUntil = now + TimeSpan.FromSeconds(30);
        Revision++;
    }

    private static DateTimeOffset Min(DateTimeOffset left, DateTimeOffset right) => left <= right ? left : right;

    private void BeginInitialTransportNegotiation()
    {
        NegotiationEpoch = 1;
        ReadinessGeneration = 1;
        CreatorTransportReady = false;
        JoinerTransportReady = false;
        TransportStatus = SessionTransportStatus.Negotiating;
    }
    internal TransferSnapshot? Terminate(SessionStatus status, DateTimeOffset now, TransferOptions? transferOptions = null)
    {
        if (status is not (SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed) || Terminal) return null;
        TransferSnapshot? failedTransfer = null;
        if (_activeTransfer is { IsTerminal: false } active)
        {
            failedTransfer = active.Fail("session_terminated", now, transferOptions);
            RecordTransferMutation(active);
        }
        Status = status; TransportStatus = SessionTransportStatus.Unavailable; CreatorTransportReady = false; JoinerTransportReady = false; Code = string.Empty; Creator = null; JoinerCredential = null; LastActivityAt = now; Revision++;
        if (failedTransfer is not null) failedTransfer = failedTransfer with { SessionRevision = Revision };
        return failedTransfer;
    }
    internal void Touch(DateTimeOffset now) { if (!Terminal) { LastActivityAt = now; Revision++; } }
    public SessionSnapshot Snapshot(bool recoveryRetryEligible = false) => new(Id, Status, CreatedAt, PairingCodeExpiresAt, LastActivityAt, new(_creatorParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved), JoinerId is { } id ? new(id, ParticipantRole.Joiner, JoinerPermission) : null, ApprovalDeadline, ConnectionDeadline, Revision, new(TransportStatus, NegotiationEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture), ReadinessGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture), CreatorTransportReady, JoinerTransportReady), RecoverySnapshot, recoveryRetryEligible);
}

internal sealed record RecoveryOperationReplay(Guid ParticipantId, RecoveryOperationCommand Command, SessionError Error, DateTimeOffset ExpiresAt);

internal sealed class RecoveryCycle(Guid id, RecoveryPurpose purpose, DateTimeOffset startedAt, DateTimeOffset deadlineAt, DateTimeOffset passiveDeadlineAt, long startRevision)
{
    private int _creatorTicketIssuances;
    private int _joinerTicketIssuances;
    internal Guid Id { get; } = id;
    internal long StartRevision { get; } = startRevision;
    internal RecoveryPurpose Purpose { get; private set; } = purpose;
    internal RecoveryCycleStatus Status { get; private set; } = RecoveryCycleStatus.Active;
    internal DateTimeOffset StartedAt { get; } = startedAt;
    internal DateTimeOffset DeadlineAt { get; } = deadlineAt;
    internal DateTimeOffset PassiveDeadlineAt { get; } = passiveDeadlineAt;
    internal DateTimeOffset? ReplacementDeadlineAt { get; private set; }
    internal bool ReplacementUsed { get; private set; }
    internal bool TryIssue(ParticipantRole role)
    {
        if (role == ParticipantRole.Creator && _creatorTicketIssuances < 6) { _creatorTicketIssuances++; return true; }
        if (role == ParticipantRole.Joiner && _joinerTicketIssuances < 6) { _joinerTicketIssuances++; return true; }
        return false;
    }
    internal void UseReplacement(DateTimeOffset deadline) { ReplacementUsed = true; ReplacementDeadlineAt = deadline; }
    internal void TransitionToTransport()
    {
        if (Status == RecoveryCycleStatus.Active && Purpose == RecoveryPurpose.SignalROnly)
            Purpose = RecoveryPurpose.Transport;
    }
    internal void MarkPassiveExpired() => PassiveExpired = true;
    internal bool PassiveExpired { get; private set; }
    internal void SetStatus(RecoveryCycleStatus status) => Status = status;
    internal RecoveryCycleSnapshot Snapshot(DateTimeOffset? cooldown) => new(Id.ToString("D"), Purpose, Status, StartedAt, DeadlineAt, PassiveDeadlineAt, ReplacementDeadlineAt, ReplacementUsed, 6 - _creatorTicketIssuances, 6 - _joinerTicketIssuances, cooldown);
}

internal sealed record AdmissionReplay(long Sequence, Guid OperationId, string Fingerprint, TransferError Result, Guid? TransferId);

internal sealed class SessionTransfer
{
    private readonly Dictionary<Guid, TransferOperationReplay> _lastOperations = [];
    internal SessionTransfer(Guid sessionId, Guid transferId, Guid senderId, Guid receiverId, TransferMetadata metadata,
        DateTimeOffset now, DateTimeOffset consentDeadline, long negotiationEpoch, long readinessGeneration)
    {
        SessionId = sessionId; TransferId = transferId; SenderId = senderId; ReceiverId = receiverId;
        Metadata = metadata; CreatedAt = UpdatedAt = now; ConsentDeadline = consentDeadline; Status = TransferStatus.Requested; Revision = 1;
        NegotiationEpoch = negotiationEpoch; ReadinessGeneration = readinessGeneration;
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
    internal long NegotiationEpoch { get; private set; }
    internal long ReadinessGeneration { get; private set; }
    internal long Revision { get; private set; }
    internal string? TerminalReason { get; private set; }
    internal bool ReceiverReportedSuccess { get; private set; }
    internal bool SenderReportedSuccess { get; private set; }
    internal bool HasSuccessfulOutcome => ReceiverReportedSuccess || SenderReportedSuccess;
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
    internal void BindTransport(long negotiationEpoch, long readinessGeneration)
    { NegotiationEpoch = negotiationEpoch; ReadinessGeneration = readinessGeneration; }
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
        ReceiverReportedSuccess, SenderReportedSuccess, NegotiationEpoch, ReadinessGeneration);
    private void SetTerminal(TransferStatus terminal, string? reason, DateTimeOffset now, TransferOptions options)
    { Status = terminal; TerminalReason = reason; InactivityDeadline = null; VerificationDeadline = null; AcknowledgementDeadline = null; ReconciliationDeadline = null; RetainUntil = now + options.TerminalRetention; Change(now); }
    private void Change(DateTimeOffset now) { UpdatedAt = now; Revision++; }
}

internal sealed record TransferOperationReplay(long Sequence, Guid OperationId, string Fingerprint, TransferError Result);
