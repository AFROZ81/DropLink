using DropLink.Core.Sessions;
using System.Security.Cryptography;
using System.Text;
namespace DropLink.Infrastructure.Sessions;

public sealed class InMemorySessionManager : ISessionManager, ISessionSynchronizationAccessor
{
    private readonly SessionOptions options;
    private readonly TimeProvider time;
    private readonly IPairingCodeGenerator codes;
    private readonly ICredentialService credentials;
    private readonly TransferOptions transferOptions;
    private object Gate => Synchronization.Gate;
    public SessionSynchronization Synchronization { get; }
    private readonly Dictionary<Guid, Session> _sessions = [];
    private readonly HashSet<Guid> _pendingTransportNotifications = [];
    private readonly Dictionary<string, Guid> _codes = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, SessionCleanupEvent> _pendingCleanupEvents = [];
    private readonly Dictionary<Guid, List<TransferCleanupEvent>> _pendingTransferEvents = [];
    public InMemorySessionManager(SessionOptions options, TimeProvider time, IPairingCodeGenerator codes, ICredentialService credentials, TransferOptions? transferOptions = null, SessionSynchronization? synchronization = null)
    { options.Validate(); this.options = options; this.time = time; this.codes = codes; this.credentials = credentials; this.transferOptions = transferOptions ?? TransferOptions.Default; this.transferOptions.Validate(); Synchronization = synchronization ?? new SessionSynchronization(); }
    public SessionOperationResult Create()
    {
        lock (Gate)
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
        lock (Gate)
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
        lock (Gate)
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
        lock (Gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); if (s.Status != SessionStatus.AwaitingApproval || s.JoinerId != participantId || !Authorized(s, participantId, credential, ParticipantRole.Joiner, ParticipantPermission.Pending)) return SessionOperationResult.Fail(SessionError.Unauthorized); s.Withdraw(now); return new(SessionError.None, s.Snapshot()); }
    }
    public SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential)
    {
        lock (Gate)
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
        lock (Gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (!Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); return new(SessionError.None, s.Snapshot()); }
    }
    public AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential)
    {
        lock (Gate)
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
        lock (Gate)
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
        lock (Gate)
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
            var recovery = session.RecoverySnapshot;
            var replacementDeadline = recovery is { Purpose: RecoveryPurpose.Transport, Status: RecoveryCycleStatus.Active,
                ReplacementUsed: true, ReplacementDeadlineAt: { } deadline } && session.TransportStatus == SessionTransportStatus.Negotiating
                ? deadline
                : (DateTimeOffset?)null;
            var authorizedInitiator = session.Status == SessionStatus.Connecting && session.TransportStatus == SessionTransportStatus.Negotiating
                ? ParticipantRole.Creator
                : replacementDeadline is { } currentDeadline && time.GetUtcNow() < currentDeadline
                    ? ParticipantRole.Creator
                    : (ParticipantRole?)null;
            return new(session.Id, session.Status, session.ConnectionDeadline, signalingDeadline, sender, recipient,
                session.Revision, session.NegotiationEpoch, session.ReadinessGeneration, session.TransportStatus,
                authorizedInitiator, session.Status == SessionStatus.Connecting ? session.ConnectionDeadline : replacementDeadline,
                recovery is { Status: RecoveryCycleStatus.Active } activeRecovery && Guid.TryParse(activeRecovery.CycleId, out var activeCycleId)
                    ? activeCycleId : null,
                recovery?.Status == RecoveryCycleStatus.Active, recovery?.ReplacementUsed == true);
        }
    }
    public SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential)
    {
        lock (Gate)
        {
            var priorSnapshot = _sessions.TryGetValue(sessionId, out var priorSession) ? priorSession.Snapshot() : null;
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
            var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
            if (!Authorized(session, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            var snapshot = session.Snapshot(session.CanStartRecovery(time.GetUtcNow()));
            var transportChanged = _pendingTransportNotifications.Remove(session.Id) || HasTransportChanged(priorSnapshot, snapshot);
            return new(SessionError.None, snapshot, StateChanged: transportChanged);
        }
    }
    public SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false)
    {
        lock (Gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (permission != ParticipantPermission.Approved || !Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); var transfer = s.Terminate(failed ? SessionStatus.Failed : SessionStatus.Closed, now, transferOptions); if (transfer is not null) RecordTransferTransition(new(s.Id, transfer.TransferId, transfer, "session_terminated")); RemoveCode(s.Id); Sweep(now); return new(SessionError.None, s.Snapshot()); }
    }

    public RecoveryOperationResult StartOrJoinRecovery(Guid sessionId, Guid participantId, string? credential, long expectedRevision, RecoveryPurpose purpose)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return new(SessionError.NotFound);
            if (!TryAuthorizedRole(session, participantId, credential, out var role)) return new(SessionError.Unauthorized);
            var logicalDeadline = session.LastActivityAt + options.InactivityLifetime;
            return session.StartOrJoinRecovery(role, purpose, expectedRevision, now, logicalDeadline);
        }
    }

    public RecoveryOperationResult ExecuteRecoveryOperation(Guid sessionId, Guid participantId, string? credential, RecoveryOperationCommand command)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            var priorSnapshot = _sessions.TryGetValue(sessionId, out var priorSession) ? priorSession.Snapshot() : null;
            Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return new(SessionError.NotFound);
            var transportChangedDuringSweep = _pendingTransportNotifications.Remove(session.Id) || HasTransportChanged(priorSnapshot, session.Snapshot());
            if (!TryAuthorizedRole(session, participantId, credential, out var role)) return new(SessionError.Unauthorized);
            if (command.RequestId == Guid.Empty || command.ExpectedRevision < 0)
                return new(SessionError.InvalidInput, session.Snapshot(session.CanStartRecovery(now)), TransportStateChanged: transportChangedDuringSweep);

            if (session.FindRecoveryOperationReplay(command.RequestId) is { } replay)
            {
                var matches = replay.ParticipantId == participantId && replay.Command == command;
                return matches
                    ? new(replay.Error, session.Snapshot(session.CanStartRecovery(now)), Replay: true,
                        TransportStateChanged: transportChangedDuringSweep)
                    : new(SessionError.Conflict, session.Snapshot(session.CanStartRecovery(now)), Replay: true,
                        RequestIdConflict: true, TransportStateChanged: transportChangedDuringSweep);
            }

            // Reserve bounded replay capacity before applying a state mutation. Otherwise an
            // operation could commit and then fail without a replay record at capacity.
            if (!session.CanSaveRecoveryOperationReplay)
                return new(SessionError.CapacityReached, session.Snapshot(session.CanStartRecovery(now)), TransportStateChanged: transportChangedDuringSweep);

            var error = SessionError.Conflict;
            var cycleCreated = false;
            var epoch = command.NegotiationEpoch.GetValueOrDefault();
            var generation = command.ReadinessGeneration.GetValueOrDefault();
            var countersMatch = command.NegotiationEpoch is not null && epoch == session.NegotiationEpoch &&
                command.ReadinessGeneration is not null && generation == session.ReadinessGeneration;
            if (countersMatch)
            {
                switch (command.Kind)
                {
                    case RecoveryOperationKind.StartSignalROnly:
                    case RecoveryOperationKind.StartTransport:
                        if (command.RecoveryCycleId is null || session.RecoverySnapshot is { Status: RecoveryCycleStatus.Active, CycleId: var activeCycle } && Guid.TryParse(activeCycle, out var activeId) && activeId == command.RecoveryCycleId)
                        {
                            var started = session.StartOrJoinRecovery(role,
                                command.Kind == RecoveryOperationKind.StartSignalROnly ? RecoveryPurpose.SignalROnly : RecoveryPurpose.Transport,
                                command.ExpectedRevision, now, session.LastActivityAt + options.InactivityLifetime);
                            error = started.Error;
                            cycleCreated = started.CycleCreated;
                        }
                        break;
                    case RecoveryOperationKind.RequestReplacementNegotiation:
                        if (command.RecoveryCycleId is { } replacementCycle && command.ExpectedRevision == session.Revision &&
                            session.RequestReplacement(role, replacementCycle, epoch, generation, now)) error = SessionError.None;
                        break;
                    case RecoveryOperationKind.ReportTransportLoss:
                        if (command.RecoveryCycleId is { } lossCycle && command.ExpectedRevision == session.Revision)
                        {
                            var loss = session.ReportRecoveryTransportLoss(lossCycle, epoch, generation, now, transferOptions);
                            if (loss.Changed)
                            {
                                error = SessionError.None;
                                if (loss.InterruptedTransfer is { } interrupted)
                                    RecordTransferTransition(new(session.Id, interrupted.TransferId, interrupted, "transport_interrupted"));
                            }
                        }
                        break;
                    case RecoveryOperationKind.ReportReadiness:
                        if (command.RecoveryCycleId is { } readinessCycle && session.RecoveryCycleStartRevision is { } startRevision &&
                            command.ExpectedRevision >= startRevision && command.ExpectedRevision <= session.Revision &&
                            session.ReportRecoveryReadiness(role, readinessCycle, epoch, generation, now)) error = SessionError.None;
                        break;
                }
            }

            if (!session.TrySaveRecoveryOperationReplay(command.RequestId, participantId, command, error, now))
                return new(SessionError.CapacityReached, session.Snapshot(session.CanStartRecovery(now)), TransportStateChanged: transportChangedDuringSweep);
            var finalSnapshot = session.Snapshot(session.CanStartRecovery(now));
            return new(error, finalSnapshot, cycleCreated,
                TransportStateChanged: transportChangedDuringSweep || HasTransportChanged(priorSnapshot, finalSnapshot));
        }
    }

    public SessionOperationResult ReportRecoveryTransportLoss(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (!TryAuthorizedRole(session, participantId, credential, out _)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            var loss = session.ReportRecoveryTransportLoss(cycleId, epoch, generation, now, transferOptions);
            if (!loss.Changed) return SessionOperationResult.Fail(SessionError.Conflict);
            if (loss.InterruptedTransfer is { } interrupted)
                RecordTransferTransition(new(session.Id, interrupted.TransferId, interrupted, "transport_interrupted"));
            return new(SessionError.None, session.Snapshot());
        }
    }

    public SessionOperationResult ReportRecoveryReadiness(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) =>
        MutateRecovery(sessionId, participantId, credential, cycleId, (session, role, now) => session.ReportRecoveryReadiness(role, cycleId, epoch, generation, now));

    public SessionOperationResult RequestReplacementNegotiation(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) =>
        MutateRecovery(sessionId, participantId, credential, cycleId, (session, role, now) => session.RequestReplacement(role, cycleId, epoch, generation, now));

    public SessionOperationResult CompleteRecovery(Guid sessionId, Guid participantId, string? credential, Guid cycleId, bool exhausted) =>
        MutateRecovery(sessionId, participantId, credential, cycleId, (session, role, now) => exhausted ? session.ExhaustRecovery(cycleId, now) : CompleteActiveRecovery(session, cycleId, now));

    public SessionOperationResult SettleSignalRRecoveryConnection(AuthenticatedParticipant participant, Guid cycleId,
        IReadOnlyCollection<Guid> currentlyConnectedParticipantIds)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            var before = _sessions.TryGetValue(participant.SessionId, out var existing) ? existing.Snapshot() : null;
            Sweep(now);
            if (!_sessions.TryGetValue(participant.SessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (participant.Permission != ParticipantPermission.Approved ||
                ResolveTicketParticipant(participant.SessionId, participant.ParticipantId) != participant)
                return SessionOperationResult.Fail(SessionError.Unauthorized);
            var bothApprovedParticipantsConnected = session.JoinerId is { } joinerId &&
                session.JoinerPermission == ParticipantPermission.Approved &&
                currentlyConnectedParticipantIds.Contains(session.Creator!.ParticipantId) &&
                currentlyConnectedParticipantIds.Contains(joinerId);
            var settlement = session.SettleSignalRRecoveryConnection(cycleId, bothApprovedParticipantsConnected, now);
            if (!settlement.Authorized)
                return SessionOperationResult.Fail(SessionError.Conflict);

            var snapshot = session.Snapshot(session.CanStartRecovery(now));
            return new(SessionError.None, snapshot, StateChanged: settlement.Changed || HasTransportChanged(before, snapshot));
        }
    }

    public SessionOperationResult ReadRecoveryState(Guid sessionId, Guid participantId, string? credential)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (!TryAuthorizedRole(session, participantId, credential, out _)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            return new(SessionError.None, session.Snapshot(session.CanStartRecovery(now)), StateChanged: false);
        }
    }

    public bool TryUseRecoveryTicketBudget(Guid sessionId, Guid participantId, string? credential, Guid cycleId) =>
        MutateRecovery(sessionId, participantId, credential, cycleId, (session, role, now) => session.IssueRecoveryTicketBudget(role, cycleId, now)).Succeeded;

    public ConnectionTicketAuthorization? GetConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? requestedRecoveryCycleId)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(participant.SessionId, out var session) ||
                ResolveTicketParticipant(session.Id, participant.ParticipantId) != participant)
                return null;

            if (session.Status != SessionStatus.Connected)
                return requestedRecoveryCycleId is null ? new(null, null) : null;

            if (participant.Permission != ParticipantPermission.Approved)
                return null;

            if (session.RecoverySnapshot is { Status: RecoveryCycleStatus.Active } cycle &&
                Guid.TryParse(cycle.CycleId, out var cycleId) && now < cycle.DeadlineAt)
                return requestedRecoveryCycleId == cycleId ? new(cycleId, cycle.DeadlineAt) : null;

            if (requestedRecoveryCycleId is not null) return null;
            return session.HasConsumedInitialTicket(participant.Role) ? null : new(null, null);
        }
    }

    public bool IsConnectionTicketAuthorizationCurrent(AuthenticatedParticipant participant, Guid? recoveryCycleId)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(participant.SessionId, out var session) ||
                ResolveTicketParticipant(session.Id, participant.ParticipantId) != participant)
                return false;

            if (recoveryCycleId is null)
                return session.Status != SessionStatus.Connected ||
                    session.RecoverySnapshot is not { Status: RecoveryCycleStatus.Active } && !session.HasConsumedInitialTicket(participant.Role);

            return participant.Permission == ParticipantPermission.Approved &&
                session.Status == SessionStatus.Connected &&
                session.RecoverySnapshot is { Status: RecoveryCycleStatus.Active } cycle &&
                Guid.TryParse(cycle.CycleId, out var activeCycleId) && activeCycleId == recoveryCycleId.Value &&
                now < cycle.DeadlineAt;
        }
    }

    public bool TryConsumeConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? recoveryCycleId)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(participant.SessionId, out var session) ||
                ResolveTicketParticipant(session.Id, participant.ParticipantId) != participant)
                return false;

            if (recoveryCycleId is null)
            {
                if (session.Status != SessionStatus.Connected) return session.TryConsumeInitialTicket(participant.Role);
                return session.RecoverySnapshot is not { Status: RecoveryCycleStatus.Active } && session.TryConsumeInitialTicket(participant.Role);
            }

            return participant.Permission == ParticipantPermission.Approved &&
                session.Status == SessionStatus.Connected &&
                session.RecoverySnapshot is { Status: RecoveryCycleStatus.Active } cycle &&
                Guid.TryParse(cycle.CycleId, out var activeCycleId) && activeCycleId == recoveryCycleId.Value &&
                now < cycle.DeadlineAt;
        }
    }

    public bool TryUseRecoveryTicketBudget(AuthenticatedParticipant participant, Guid cycleId)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(participant.SessionId, out var session) ||
                ResolveTicketParticipant(session.Id, participant.ParticipantId) != participant ||
                participant.Permission != ParticipantPermission.Approved ||
                session.Status != SessionStatus.Connected ||
                session.RecoverySnapshot is not { Status: RecoveryCycleStatus.Active } cycle ||
                !Guid.TryParse(cycle.CycleId, out var activeCycleId) || activeCycleId != cycleId || now >= cycle.DeadlineAt)
                return false;

            return session.IssueRecoveryTicketBudget(participant.Role, cycleId, now);
        }
    }

    private SessionOperationResult MutateRecovery(Guid sessionId, Guid participantId, string? credential, Guid cycleId,
        Func<Session, ParticipantRole, DateTimeOffset, bool> mutation)
    {
        lock (Gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (!TryAuthorizedRole(session, participantId, credential, out var role)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            if (!mutation(session, role, now)) return SessionOperationResult.Fail(SessionError.Conflict);
            return new(SessionError.None, session.Snapshot());
        }
    }

    private bool TryAuthorizedRole(Session session, Guid participantId, string? credential, out ParticipantRole role)
    {
        role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
        var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
        return permission == ParticipantPermission.Approved && Authorized(session, participantId, credential, role, permission);
    }

    private static bool CompleteActiveRecovery(Session session, Guid cycleId, DateTimeOffset now)
    {
        if (session.RecoverySnapshot is not { Status: RecoveryCycleStatus.Active, CycleId: var activeId } cycle || !Guid.TryParse(activeId, out var parsed) || parsed != cycleId ||
            cycle.Purpose != RecoveryPurpose.Transport || session.TransportStatus != SessionTransportStatus.Ready) return false;
        session.FinishRecoveryCycle(RecoveryCycleStatus.Completed, now);
        return true;
    }

    public TransferOperationResult AdmitTransfer(Guid sessionId, Guid participantId, string? credential, CreateTransferRequest request)
    {
        lock (Gate)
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
            else if (session.TransportStatus != SessionTransportStatus.Ready)
                resultError = TransferError.StaleTransport;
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
                    now + transferOptions.ConsentLifetime, session.NegotiationEpoch, session.ReadinessGeneration);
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
        lock (Gate)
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
        lock (Gate)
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

    // Transfer authorization is deliberately operation-specific: admission binds the authoritative
    // current Ready epoch/generation; accepted/transferring progression requires that binding; Accept requires a fresh explicit
    // Ready binding; Reject, Cancel, and authenticated reads do not. Failed outcomes may terminalize
    // an authorized participant report, while successful outcomes require the transfer binding and
    // current Ready state unless an earlier success is being boundedly reconciled.
    public TransferOperationResult DecideTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferDecisionRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"decision|{request.Decision}|{request.ExpectedNegotiationEpoch}|{request.ExpectedReadinessGeneration}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Requested) return TransferError.InvalidState;
                if (request.Decision == TransferDecision.Accept)
                {
                    if (!MatchesCurrentTransport(session, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration))
                        return TransferError.StaleTransport;
                    transfer.BindTransport(session.NegotiationEpoch, session.ReadinessGeneration);
                    transfer.Accept(now, transferOptions);
                }
                else if (request.Decision == TransferDecision.Reject) transfer.Reject(now, transferOptions);
                else return TransferError.InvalidInput;
                CommitTransferChange(session, transfer, now, transfer.IsTerminal);
                return TransferError.None;
            });

    public TransferOperationResult StartTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferStartRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.SenderId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"start|{request.ExpectedNegotiationEpoch}|{request.ExpectedReadinessGeneration}", (session, transfer, now) =>
            {
                if (participantId != transfer.SenderId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Accepted) return TransferError.InvalidState;
                if (!TransferBindingIsCurrent(session, transfer, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration))
                    return TransferError.StaleTransport;
                transfer.Start(now); CommitTransferChange(session, transfer, now, activity: false); return TransferError.None;
            });

    public TransferOperationResult ReportTransferProgress(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferProgressRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"progress|{request.ReceivedBytes}|{request.ExpectedNegotiationEpoch}|{request.ExpectedReadinessGeneration}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Transferring) return TransferError.InvalidState;
                if (!TransferBindingIsCurrent(session, transfer, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration))
                    return TransferError.StaleTransport;
                if (request.ReceivedBytes < transfer.ReceivedBytes || request.ReceivedBytes > transfer.Metadata.DeclaredBytes)
                    return TransferError.InvalidInput;
                if (request.ReceivedBytes == transfer.ReceivedBytes) return TransferError.None;
                transfer.Progress(request.ReceivedBytes, now, transferOptions); CommitTransferChange(session, transfer, now, activity: false); return TransferError.None;
            });

    public TransferOperationResult BeginTransferVerification(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferVerificationRequest request) =>
        MutateTransfer(sessionId, participantId, credential, transferId, transfer => participantId == transfer.ReceiverId, request.OperationId, request.OperationSequence, request.ExpectedRevision,
            $"verify|{request.ReceivedBytes}|{request.ExpectedNegotiationEpoch}|{request.ExpectedReadinessGeneration}", (session, transfer, now) =>
            {
                if (participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (transfer.Status != TransferStatus.Transferring) return TransferError.InvalidState;
                if (!TransferBindingIsCurrent(session, transfer, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration))
                    return TransferError.StaleTransport;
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
            $"outcome|{request.Outcome}|{request.ReasonCode}|{request.AcknowledgementConfirmed}|{request.ExpectedNegotiationEpoch}|{request.ExpectedReadinessGeneration}", (session, transfer, now) =>
            {
                if (participantId != transfer.SenderId && participantId != transfer.ReceiverId) return TransferError.Unauthorized;
                if (request.Outcome == TransferOutcome.Succeeded && (transfer.Status != TransferStatus.Verifying || !request.AcknowledgementConfirmed))
                    return TransferError.InvalidState;
                if (transfer.IsTerminal) return TransferError.InvalidState;
                if (request.Outcome == TransferOutcome.Succeeded &&
                    (!TransferBindingMatches(transfer, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration) ||
                     !transfer.HasSuccessfulOutcome &&
                     !TransferBindingIsCurrent(session, transfer, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)))
                    return TransferError.StaleTransport;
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
        lock (Gate)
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

    private static bool MatchesCurrentTransport(Session session, long? epoch, long? generation) =>
        session.TransportStatus == SessionTransportStatus.Ready && epoch == session.NegotiationEpoch &&
        generation == session.ReadinessGeneration;

    private static bool TransferBindingMatches(SessionTransfer transfer, long? epoch, long? generation) =>
        epoch == transfer.NegotiationEpoch && generation == transfer.ReadinessGeneration;

    private static bool TransferBindingIsCurrent(Session session, SessionTransfer transfer, long? epoch, long? generation) =>
        MatchesCurrentTransport(session, epoch, generation) && transfer.NegotiationEpoch == session.NegotiationEpoch &&
        transfer.ReadinessGeneration == session.ReadinessGeneration;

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
    private static bool HasTransportChanged(SessionSnapshot? before, SessionSnapshot after) =>
        before is not null && before.Transport != after.Transport;
    private void Sweep(DateTimeOffset now, List<SessionCleanupEvent>? transitions = null)
    {
        foreach (var s in _sessions.Values.ToArray())
        {
            if (s.Terminal) { _sessions.Remove(s.Id); _pendingTransportNotifications.Remove(s.Id); RemoveCode(s.Id); continue; }
            s.PruneRecoveryOperationReplays(now);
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

            var transportBeforeRecoveryDeadline = s.TransportStatus;
            if (s.ProcessRecoveryDeadline(now) && s.TransportStatus != transportBeforeRecoveryDeadline)
            {
                if (transitions is not null)
                    RecordTransition(new(s.Snapshot(), null, "recovery_transport_deadline"), transitions);
                else
                    _pendingTransportNotifications.Add(s.Id);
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
        lock (Gate) { var before = _sessions.Count; Sweep(time.GetUtcNow()); return before - _sessions.Count; }
    }

    public IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents()
    {
        lock (Gate)
        {
            var transitions = new List<SessionCleanupEvent>();
            Sweep(time.GetUtcNow(), transitions);
            var latestBySession = new Dictionary<Guid, SessionCleanupEvent>(_pendingCleanupEvents);
            foreach (var transition in transitions) latestBySession[transition.Session.SessionId] = transition;
            foreach (var sessionId in _pendingTransportNotifications.ToArray())
            {
                if (_sessions.TryGetValue(sessionId, out var session))
                    latestBySession[sessionId] = new(session.Snapshot(), null, "recovery_transport_deadline");
                _pendingTransportNotifications.Remove(sessionId);
            }
            _pendingCleanupEvents.Clear();
            return latestBySession.Values.ToArray();
        }
    }

    public IReadOnlyList<TransferCleanupEvent> CleanupExpiredTransfersWithEvents()
    {
        lock (Gate)
        {
            Sweep(time.GetUtcNow());
            var events = _pendingTransferEvents.Values.SelectMany(items => items).ToArray();
            _pendingTransferEvents.Clear();
            return events;
        }
    }
}
