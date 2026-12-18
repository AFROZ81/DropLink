using DropLink.Core.Sessions;
using System.Security.Cryptography;
using System.Text;
namespace DropLink.Infrastructure.Sessions;

public sealed class InMemorySessionManager : ISessionManager
{
    private readonly SessionOptions options;
    private readonly TimeProvider time;
    private readonly IPairingCodeGenerator codes;
    private readonly ICredentialService credentials;
    private readonly TransferOptions transferOptions;
    private readonly object _gate = new();
    private readonly Dictionary<Guid, Session> _sessions = [];
    private readonly Dictionary<string, Guid> _codes = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, SessionCleanupEvent> _pendingCleanupEvents = [];
    private readonly Dictionary<Guid, List<TransferCleanupEvent>> _pendingTransferEvents = [];
    public InMemorySessionManager(SessionOptions options, TimeProvider time, IPairingCodeGenerator codes, ICredentialService credentials, TransferOptions? transferOptions = null)
    { options.Validate(); this.options = options; this.time = time; this.codes = codes; this.credentials = credentials; this.transferOptions = transferOptions ?? TransferOptions.Default; this.transferOptions.Validate(); }
    public SessionOperationResult Create()
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (OccupiedSessionSlots() >= options.MaximumSessions) return SessionOperationResult.Fail(SessionError.CapacityReached);
            for (var i = 0; i < options.CodeAttempts; i++)
            {
                var code = codes.Generate(); if (code.Length != 6 || code.Any(c => c < '0' || c > '9')) continue;
                if (_codes.ContainsKey(code)) continue;
                var id = Guid.NewGuid(); var pid = Guid.NewGuid(); var issued = credentials.Issue(id, pid, ParticipantRole.Creator);
                var session = new Session(id, code, now, issued.StoredCredential, options.PairingCodeLifetime, transferOptions.AbsoluteSessionLifetime); _sessions.Add(id, session); _codes.Add(code, id);
                return new(SessionError.None, session.Snapshot(), new(id, pid, issued.RawCredential, session.Snapshot()), code);
            }
            return SessionOperationResult.Fail(SessionError.CodeUnavailable);
        }
    }
    public SessionOperationResult Join(string? pairingCode)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (pairingCode is null || pairingCode.Length != 6 || pairingCode.Any(c => c < '0' || c > '9') || !_codes.TryGetValue(pairingCode, out var id) || !_sessions.TryGetValue(id, out var s)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (now >= s.PairingCodeExpiresAt) { s.Terminate(SessionStatus.Expired, now, transferOptions); _codes.Remove(pairingCode); return SessionOperationResult.Fail(SessionError.NotFound); }
            if (s.Status != SessionStatus.WaitingForPeer) return SessionOperationResult.Fail(SessionError.Conflict);
            var pid = Guid.NewGuid(); var issued = credentials.Issue(id, pid, ParticipantRole.Joiner); s.Reserve(pid, issued.StoredCredential, now, options.ApprovalLifetime);
            return new(SessionError.None, s.Snapshot(), new(id, pid, issued.RawCredential, s.Snapshot()));
        }
    }
    public SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (!Authorized(s, actorId, credential, ParticipantRole.Creator, ParticipantPermission.Approved)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            if (s.Status != SessionStatus.AwaitingApproval || s.JoinerId != pendingParticipantId || s.JoinerCredential is null) return SessionOperationResult.Fail(SessionError.InvalidState);
            if (!approve) { s.Withdraw(now); return new(SessionError.None, s.Snapshot()); }
            RemoveCode(s.Id); s.Approve(now, options.ConnectionLifetime); return new(SessionError.None, s.Snapshot());
        }
    }
    public SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); if (s.Status != SessionStatus.AwaitingApproval || s.JoinerId != participantId || !Authorized(s, participantId, credential, ParticipantRole.Joiner, ParticipantPermission.Pending)) return SessionOperationResult.Fail(SessionError.Unauthorized); s.Withdraw(now); return new(SessionError.None, s.Snapshot()); }
    }
    public SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
            var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
            if (permission != ParticipantPermission.Approved || !Authorized(session, participantId, credential, role, permission))
                return SessionOperationResult.Fail(SessionError.Unauthorized);
            if (session.HasReportedConnected(role))
                return session.Status is SessionStatus.Connecting or SessionStatus.Connected
                    ? new(SessionError.None, session.Snapshot(), StateChanged: false)
                    : SessionOperationResult.Fail(SessionError.InvalidState);
            if (session.Status != SessionStatus.Connecting) return SessionOperationResult.Fail(SessionError.InvalidState);
            if (!session.ReportConnected(role, now)) return SessionOperationResult.Fail(SessionError.InvalidState);
            return new(SessionError.None, session.Snapshot());
        }
    }
    public SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (!Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); return new(SessionError.None, s.Snapshot()); }
    }
    public AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session) || session.Terminal) return null;
            if (session.Creator is { } creator && credentials.Verify(credential, creator))
                return new(session.Id, creator.ParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved);
            if (session.JoinerCredential is { } joiner && credentials.Verify(credential, joiner))
                return new(session.Id, joiner.ParticipantId, ParticipantRole.Joiner, session.JoinerPermission);
            return null;
        }
    }
    public AuthenticatedParticipant? ResolveTicketParticipant(Guid sessionId, Guid participantId)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session) || session.Terminal) return null;
            if (session.Creator?.ParticipantId == participantId)
                return new(session.Id, participantId, ParticipantRole.Creator, ParticipantPermission.Approved);
            if (session.JoinerId != participantId || session.JoinerCredential is null) return null;
            if (session.Status == SessionStatus.AwaitingApproval && session.JoinerPermission == ParticipantPermission.Pending)
                return new(session.Id, participantId, ParticipantRole.Joiner, ParticipantPermission.Pending);
            if ((session.Status is SessionStatus.Connecting or SessionStatus.Connected) && session.JoinerPermission == ParticipantPermission.Approved)
                return new(session.Id, participantId, ParticipantRole.Joiner, ParticipantPermission.Approved);
            return null;
        }
    }
    public SignalingParticipantContext? ResolveSignalingContext(Guid sessionId, Guid participantId)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session) ||
                session.Status is not (SessionStatus.Connecting or SessionStatus.Connected) ||
                session.Creator is not { } creator ||
                session.JoinerCredential is not { } joiner ||
                session.JoinerId is not { } joinerId ||
                session.JoinerPermission != ParticipantPermission.Approved)
                return null;

            var creatorParticipant = new AuthenticatedParticipant(session.Id, creator.ParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved);
            var joinerParticipant = new AuthenticatedParticipant(session.Id, joinerId, ParticipantRole.Joiner, ParticipantPermission.Approved);
            var sender = participantId == creator.ParticipantId ? creatorParticipant : participantId == joinerId ? joinerParticipant : null;
            if (sender is null) return null;
            var recipient = sender.Role == ParticipantRole.Creator ? joinerParticipant : creatorParticipant;
            var signalingDeadline = session.Status == SessionStatus.Connecting
                ? session.ConnectionDeadline ?? time.GetUtcNow()
                : session.LastActivityAt + options.InactivityLifetime;
            return new(session.Id, session.Status, session.ConnectionDeadline, signalingDeadline, sender, recipient);
        }
    }
    public SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
            var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
            if (!Authorized(session, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            return new(SessionError.None, session.Snapshot());
        }
    }
    public SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (permission != ParticipantPermission.Approved || !Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); var transfer = s.Terminate(failed ? SessionStatus.Failed : SessionStatus.Closed, now, transferOptions); if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "session_terminated")); RemoveCode(s.Id); Sweep(now); return new(SessionError.None, s.Snapshot()); }
    }

    public TransferOperationResult AdmitTransfer(Guid sessionId, Guid participantId, string? credential, CreateTransferRequest request)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return TransferOperationResult.Fail(TransferError.NotFound);
            var actor = AuthenticatedApproved(session, participantId, credential);
            if (actor is null) return TransferOperationResult.Fail(TransferError.Unauthorized);
            var next = session.NextAdmissionSequence(participantId);
            if (request.OperationId == Guid.Empty || request.AdmissionSequence <= 0 || request.ExpectedSessionRevision < 0 ||
                !TransferMetadata.TryCreate(request.Kind, request.DeclaredBytes, request.FileName, request.MimeHint,
                    request.Utf16CodeUnits, request.Utf8PayloadBytes, out var metadata))
                return TransferOperationResult.Fail(TransferError.InvalidInput, next);

            var fingerprint = Fingerprint(request.Kind, request.DeclaredBytes, request.FileName, request.MimeHint, request.Utf16CodeUnits, request.Utf8PayloadBytes, request.ExpectedSessionRevision);
            var previous = session.AdmissionFor(participantId);
            if (previous is { } replay && request.AdmissionSequence == replay.Sequence && request.OperationId == replay.OperationId)
            {
                if (replay.Fingerprint != fingerprint) return TransferOperationResult.Fail(TransferError.OperationIdConflict, next);
                var current = replay.TransferId is { } replayTransferId ? session.FindTransfer(replayTransferId) : null;
                var replaySnapshot = current?.Snapshot(session.Revision);
                return new(replay.Result, replaySnapshot, next, StateChanged: false, Replayed: true, TransferId: replay.TransferId,
                    CurrentSessionRevision: session.Revision, NextOperationSequence: replaySnapshot is null ? null : session.FindTransfer(replay.TransferId!.Value)?.NextOperationSequence(participantId));
            }
            if (previous is not null && request.OperationId == previous.OperationId)
                return TransferOperationResult.Fail(TransferError.OperationIdConflict, next);
            if (request.AdmissionSequence == long.MaxValue)
                return TransferOperationResult.Fail(TransferError.CapacityReached, next);
            if (request.AdmissionSequence != next || next == long.MaxValue && previous?.Sequence == long.MaxValue)
                return TransferOperationResult.Fail(TransferError.AdmissionSequenceStale, next);

            TransferError resultError;
            Guid? resultTransferId = null;
            TransferSnapshot? snapshot = null;
            if (session.Status != SessionStatus.Connected || session.JoinerPermission != ParticipantPermission.Approved)
                resultError = TransferError.InvalidState;
            else if (session.HasActiveTransfer)
                resultError = TransferError.Busy;
            else if (request.ExpectedSessionRevision != session.Revision)
                resultError = TransferError.StaleRevision;
            else if (request.AdmissionSequence == long.MaxValue)
                resultError = TransferError.CapacityReached;
            else
            {
                var receiverId = session.Creator?.ParticipantId == participantId ? session.JoinerId!.Value : session.Creator!.ParticipantId;
                var transferId = Guid.NewGuid();
                var transfer = new SessionTransfer(session.Id, transferId, participantId, receiverId, metadata!, now,
                    now + transferOptions.ConsentLifetime);
                session.SetTransfer(transfer);
                session.AdvanceTransferRevision(now, activity: false);
                snapshot = transfer.Snapshot(session.Revision);
                resultTransferId = transferId;
                resultError = TransferError.None;
            }
            session.SaveAdmission(participantId, new(request.AdmissionSequence, request.OperationId, fingerprint, resultError, resultTransferId));
            next = session.NextAdmissionSequence(participantId);
            if (resultError != TransferError.None) return TransferOperationResult.Fail(resultError, next);
            return new(TransferError.None, snapshot, next, StateChanged: true, TransferId: resultTransferId,
                CurrentSessionRevision: session.Revision, NextOperationSequence: snapshot is null ? null : session.FindTransfer(resultTransferId!.Value)?.NextOperationSequence(participantId));
        }
    }

    public TransferOperationResult ReadCurrentTransfer(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session)) return TransferOperationResult.Fail(TransferError.NotFound);
            if (AuthenticatedApproved(session, participantId, credential) is null) return TransferOperationResult.Fail(TransferError.Unauthorized);
            var transfer = session.Transfer;
            return new(TransferError.None, transfer?.Snapshot(session.Revision), session.NextAdmissionSequence(participantId), StateChanged: false,
                TransferId: transfer?.TransferId, CurrentSessionRevision: session.Revision,
                NextOperationSequence: transfer?.NextOperationSequence(participantId));
        }
    }

    public TransferOperationResult ReadTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session)) return TransferOperationResult.Fail(TransferError.NotFound);
            if (AuthenticatedApproved(session, participantId, credential) is null) return TransferOperationResult.Fail(TransferError.Unauthorized);
            return session.FindTransfer(transferId) is { } transfer
                ? new(TransferError.None, transfer.Snapshot(session.Revision), session.NextAdmissionSequence(participantId), StateChanged: false, TransferId: transferId, CurrentSessionRevision: session.Revision,
                    NextOperationSequence: transfer.NextOperationSequence(participantId))
                : TransferOperationResult.Fail(TransferError.NotFound, session.NextAdmissionSequence(participantId));
        }
    }

    public TransferOperationResult DecideTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferDecisionRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"decision|{request.Decision}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Requested) return TransferError.InvalidState;
                if (request.Decision == TransferDecision.Accept) transfer.Accept(now, transferOptions);
                else if (request.Decision == TransferDecision.Reject) transfer.Reject(now, transferOptions);
                else return TransferError.InvalidInput;
                CommitTransferChange(session, transfer, now, transfer.IsTerminal);
                return TransferError.None;
            });

    public TransferOperationResult StartTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferStartRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.SenderId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            "start", (session, transfer, now) =>
            {
                if (participantId != transfer.SenderId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Accepted) return TransferError.InvalidState;
                transfer.Start(now); CommitTransferChange(session, transfer, now, activity: false); return TransferError.None;
            });

    public TransferOperationResult ReportTransferProgress(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferProgressRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"progress|{request.ReceivedBytes}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Transferring) return TransferError.InvalidState;
                if (request.ReceivedBytes < transfer.ReceivedBytes || request.ReceivedBytes > transfer.Metadata.DeclaredBytes)
                    return TransferError.InvalidInput;
                if (request.ReceivedBytes == transfer.ReceivedBytes) return TransferError.None;
                transfer.Progress(request.ReceivedBytes, now, transferOptions); CommitTransferChange(session, transfer, now, activity: false); return TransferError.None;
            });

    public TransferOperationResult BeginTransferVerification(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferVerificationRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"verify|{request.ReceivedBytes}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Transferring) return TransferError.InvalidState;
                if (request.ReceivedBytes != transfer.Metadata.DeclaredBytes || transfer.ReceivedBytes != request.ReceivedBytes)
                    return TransferError.InvalidInput;
                transfer.BeginVerification(now, transferOptions); CommitTransferChange(session, transfer, now, activity: false); return TransferError.None;
            });

    public TransferOperationResult ReportTransferOutcome(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferOutcomeRequest request)
    {
        if (request.Outcome is not (TransferOutcome.Succeeded or TransferOutcome.Failed) ||
            (request.Outcome == TransferOutcome.Succeeded && (request.ReasonCode is not null || !request.AcknowledgementConfirmed)) ||
            (request.Outcome == TransferOutcome.Failed && (!ValidReasonCode(request.ReasonCode) || request.AcknowledgementConfirmed)))
            return TransferOperationResult.Fail(TransferError.InvalidInput);
        return MutateTransfer(sessionId, participantId, credential, transferId, _ => true, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"outcome|{request.Outcome}|{request.ReasonCode}|{request.AcknowledgementConfirmed}", (session, transfer, now) =>
            {
                if (participantId != transfer.SenderId && participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (request.Outcome == TransferOutcome.Succeeded && (transfer.Status != TransferStatus.Verifying || !request.AcknowledgementConfirmed))
                    return TransferError.InvalidState;
                if (transfer.IsTerminal) return TransferError.InvalidState;
                if (request.Outcome == TransferOutcome.Failed &&
                    (participantId == transfer.ReceiverId ? transfer.ReceiverReportedSuccess : transfer.SenderReportedSuccess))
                    return TransferError.Conflict;
                var oldRevision = transfer.Revision;
                transfer.ReportOutcome(participantId, request.Outcome == TransferOutcome.Succeeded,
                    request.Outcome == TransferOutcome.Failed ? request.ReasonCode : null, now, transferOptions);
                var changed = transfer.Revision != oldRevision;
                if (changed) CommitTransferChange(session, transfer, now, activity: transfer.IsTerminal);
                return TransferError.None;
            });
    }

    public TransferOperationResult CancelTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferCancelRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, _ => true, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            "cancel", (session, transfer, now) =>
            {
                if (participantId != transfer.SenderId && participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.IsTerminal) return TransferError.InvalidState;
                transfer.Cancel(now, transferOptions); CommitTransferChange(session, transfer, now, activity: true); return TransferError.None;
            });

    private TransferOperationResult MutateTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId,
        Func<SessionTransfer, bool> actorAllowed,
        Guid operationId, long operationSequence, long expectedRevision, string payload, Func<Session, SessionTransfer, DateTimeOffset, TransferError> mutation)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return TransferOperationResult.Fail(TransferError.NotFound);
            if (AuthenticatedApproved(session, participantId, credential) is null) return TransferOperationResult.Fail(TransferError.Unauthorized);
            if (session.FindTransfer(transferId) is not { } transfer) return TransferOperationResult.Fail(TransferError.NotFound);
            if (!actorAllowed(transfer)) return TransferOperationResult.Fail(TransferError.Unauthorized);
            if (operationId == Guid.Empty || operationSequence <= 0 || expectedRevision < 0) return TransferOperationResult.Fail(TransferError.InvalidInput);
            var fingerprint = Fingerprint(payload, expectedRevision);
            var previous = transfer.LastOperation(participantId);
            if (previous is { } replay && operationSequence == replay.Sequence && operationId == replay.OperationId)
                return replay.Fingerprint == fingerprint
                    ? new(replay.Result, transfer.Snapshot(session.Revision), StateChanged: false, Replayed: true, TransferId: transfer.TransferId,
                        CurrentSessionRevision: session.Revision, NextAdmissionSequence: session.NextAdmissionSequence(participantId),
                        NextOperationSequence: transfer.NextOperationSequence(participantId))
                    : TransferOperationResult.Fail(TransferError.OperationIdConflict);
            if (previous is not null && operationId == previous.OperationId)
                return TransferOperationResult.Fail(TransferError.OperationIdConflict);
            var nextOperation = previous is null ? 1 : previous.Sequence == long.MaxValue ? long.MaxValue : previous.Sequence + 1;
            if (operationSequence != nextOperation || (previous?.Sequence == long.MaxValue))
                return TransferOperationResult.Fail(TransferError.OperationIdConflict);
            if (expectedRevision > transfer.Revision) return TransferOperationResult.Fail(TransferError.StaleRevision);
            if (session.Status != SessionStatus.Connected) return TransferOperationResult.Fail(TransferError.InvalidState);
            var initialRevision = transfer.Revision;
            var error = mutation(session, transfer, now);
            if (error == TransferError.None)
            {
                transfer.SaveOperation(participantId, new(operationSequence, operationId, fingerprint, error));
                return new(error, transfer.Snapshot(session.Revision), StateChanged: transfer.Revision != initialRevision, TransferId: transfer.TransferId,
                    CurrentSessionRevision: session.Revision, NextAdmissionSequence: session.NextAdmissionSequence(participantId),
                    NextOperationSequence: transfer.NextOperationSequence(participantId));
            }
            return TransferOperationResult.Fail(error);
        }
    }

    private AuthenticatedParticipant? AuthenticatedApproved(Session session, Guid participantId, string? credential)
    {
        if (session.Terminal) return null;
        var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator :
            session.JoinerId == participantId && session.JoinerPermission == ParticipantPermission.Approved ? ParticipantRole.Joiner : (ParticipantRole?)null;
        if (role is null) return null;
        var permission = ParticipantPermission.Approved;
        return Authorized(session, participantId, credential, role.Value, permission)
            ? new(session.Id, participantId, role.Value, permission)
            : null;
    }

    private void CommitTransferChange(Session session, SessionTransfer transfer, DateTimeOffset now, bool activity)
    {
        session.AdvanceTransferRevision(now, activity);
        session.RecordTransferMutation(transfer);
        if (transfer.IsTerminal)
        {
            var snapshot = transfer.Snapshot(session.Revision);
            if (transfer.TerminalReason is { } reason && (reason is "consent_expired" or "transfer_inactivity" or
                "verification_timeout" or "acknowledgement_timeout" or "outcome_reconciliation_timeout" or
                "maximum_transfer_duration" or "session_terminated" or "absolute_session_expired" or "session_inactivity"))
                RecordTransferTransition(new(session.Id, transfer.TransferId, snapshot, reason));
        }
    }

    private void RecordTransferTransition(TransferCleanupEvent transition)
    {
        if (!_pendingTransferEvents.TryGetValue(transition.SessionId, out var events))
        {
            events = [];
            _pendingTransferEvents.Add(transition.SessionId, events);
        }
        // At most two pending lifecycle records per live session. Explicitly mark coalescing
        // so the I.2C publisher can reconcile the authoritative current state.
        const int maximumPendingPerSession = 2;
        if (events.Count < maximumPendingPerSession) { events.Add(transition); return; }
        var coalescedTotal = events.Sum(item => (long)item.CoalescedTransitionCount) + events.Count;
        var coalesced = (int)Math.Min(int.MaxValue, coalescedTotal);
        events.Clear();
        events.Add(transition with { ReconciliationRequired = true, CoalescedTransitionCount = coalesced });
    }

    private static bool ValidReasonCode(string? reason) => reason is
        "receiver_validation_failed" or "byte_count_mismatch" or "assembly_failed" or "channel_interrupted" or
        "local_transfer_failed" or "completion_acknowledgement_missing";

    private static string Fingerprint(params object?[] values)
    {
        var payload = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(values);
        return Convert.ToHexString(SHA256.HashData(payload));
    }
    private bool Authorized(Session s, Guid pid, string? token, ParticipantRole role, ParticipantPermission permission)
    {
        var stored = role == ParticipantRole.Creator ? s.Creator : s.JoinerCredential;
        return stored is not null && stored.SessionId == s.Id && stored.ParticipantId == pid && stored.Role == role && (role == ParticipantRole.Creator || s.JoinerPermission == permission) && !s.Terminal && credentials.Verify(token, stored);
    }
    private void Sweep(DateTimeOffset now, List<SessionCleanupEvent>? transitions = null)
    {
        foreach (var s in _sessions.Values.ToArray())
        {
            if (s.Terminal) { _sessions.Remove(s.Id); RemoveCode(s.Id); continue; }
            if (now >= s.AbsoluteExpiresAt)
            {
                var transfer = s.Terminate(SessionStatus.Expired, now, transferOptions);
                if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "absolute_session_expired"));
                RecordTransition(new(s.Snapshot(), s.JoinerId, "absolute_session_expired"), transitions);
                RemoveCode(s.Id);
                continue;
            }
            // The original code deadline takes precedence over a pending approval deadline.
            if ((s.Status is SessionStatus.WaitingForPeer or SessionStatus.AwaitingApproval) && now >= s.PairingCodeExpiresAt)
            {
                var removedParticipantId = s.JoinerId;
                var transfer = s.Terminate(SessionStatus.Expired, now, transferOptions);
                if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "session_terminated"));
                RecordTransition(new(s.Snapshot(), removedParticipantId, "session_expired"), transitions);
                RemoveCode(s.Id);
                continue;
            }
            if (s.Status == SessionStatus.AwaitingApproval && s.ApprovalDeadline <= now)
            {
                var removedParticipantId = s.JoinerId;
                s.Withdraw(now);
                RecordTransition(new(s.Snapshot(), removedParticipantId, "approval_expired"), transitions);
                continue;
            }
            if (s.Status == SessionStatus.Connecting && s.ConnectionDeadline <= now)
            {
                var transfer = s.Terminate(SessionStatus.Failed, now, transferOptions);
                if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "session_terminated"));
                RecordTransition(new(s.Snapshot(), null, "connection_timeout"), transitions);
                RemoveCode(s.Id);
                continue;
            }

            SweepTransfer(s, now);
            if (s.Status != SessionStatus.Connecting && !s.HasActiveTransfer && now - s.LastActivityAt >= options.InactivityLifetime)
            {
                var transfer = s.Terminate(SessionStatus.Expired, now, transferOptions);
                if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "session_terminated"));
                RecordTransition(new(s.Snapshot(), null, "inactivity_expired"), transitions);
                RemoveCode(s.Id);
            }
        }
        foreach (var s in _sessions.Values.Where(s => s.Terminal).ToArray()) _sessions.Remove(s.Id);
    }

    private void SweepTransfer(Session session, DateTimeOffset now)
    {
        if (session.RecentTerminalTransfer is { } retained && retained.RetainUntil <= now)
        {
            session.ClearTransfer(retained.TransferId);
            session.AdvanceTransferRevision(now, activity: false);
        }
        if (session.ActiveTransfer is not { } transfer) return;

        var deadlines = new List<(DateTimeOffset At, TransferStatus Status, string Reason, int Priority)>();
        if (transfer.Status == TransferStatus.Requested)
            deadlines.Add((transfer.ConsentDeadline, TransferStatus.Rejected, "consent_expired", 0));
        if (transfer.MaximumDeadline is { } maximum)
            deadlines.Add((maximum, TransferStatus.Failed, "maximum_transfer_duration", 1));
        if ((transfer.Status is TransferStatus.Accepted or TransferStatus.Transferring) && transfer.InactivityDeadline is { } inactivity)
            deadlines.Add((inactivity, TransferStatus.Failed, "transfer_inactivity", 2));
        if (transfer.Status == TransferStatus.Verifying && transfer.VerificationDeadline is { } verification)
            deadlines.Add((verification, TransferStatus.Failed, "verification_timeout", 3));
        if (transfer.AcknowledgementDeadline is { } acknowledgement)
            deadlines.Add((acknowledgement, TransferStatus.Failed, "acknowledgement_timeout", 4));
        if (transfer.ReconciliationDeadline is { } reconciliation)
            deadlines.Add((reconciliation, TransferStatus.Failed, "outcome_reconciliation_timeout", 5));

        var due = deadlines.Where(deadline => now >= deadline.At).OrderBy(deadline => deadline.At)
            .ThenBy(deadline => deadline.Priority).FirstOrDefault();
        if (due == default) return;
        var snapshot = transfer.Expire(due.Status, due.Reason, due.At, transferOptions);
        session.AdvanceTransferRevision(due.At, activity: true);
        session.RecordTransferMutation(transfer);
        snapshot = snapshot with { SessionRevision = session.Revision };
        RecordTransferTransition(new(session.Id, transfer.TransferId, snapshot, due.Reason));
    }
    private void RecordTransition(SessionCleanupEvent transition, List<SessionCleanupEvent>? transitions)
    {
        if (transitions is not null) transitions.Add(transition);
        else _pendingCleanupEvents[transition.Session.SessionId] = transition;
    }
    private int OccupiedSessionSlots() => _sessions.Keys.Concat(_pendingCleanupEvents.Keys).Concat(_pendingTransferEvents.Keys).Distinct().Count();
    private void RemoveCode(Guid sessionId) { var entry = _codes.FirstOrDefault(p => p.Value == sessionId); if (entry.Key is not null) _codes.Remove(entry.Key); }
    public int CleanupExpiredSessions()
    {
        lock (_gate) { var before = _sessions.Count; Sweep(time.GetUtcNow()); return before - _sessions.Count; }
    }

    public IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents()
    {
        lock (_gate)
        {
            var transitions = new List<SessionCleanupEvent>();
            Sweep(time.GetUtcNow(), transitions);
            var latestBySession = new Dictionary<Guid, SessionCleanupEvent>(_pendingCleanupEvents);
            foreach (var transition in transitions) latestBySession[transition.Session.SessionId] = transition;
            _pendingCleanupEvents.Clear();
            return latestBySession.Values.ToArray();
        }
    }

    public IReadOnlyList<TransferCleanupEvent> CleanupExpiredTransfersWithEvents()
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            var events = _pendingTransferEvents.Values.SelectMany(items => items).ToArray();
            _pendingTransferEvents.Clear();
            return events;
        }
    }
}
