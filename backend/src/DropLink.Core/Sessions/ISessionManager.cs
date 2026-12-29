namespace DropLink.Core.Sessions;

public interface IPairingCodeGenerator { string Generate(); }
public interface ISessionManager
{
    SessionOperationResult Create();
    SessionOperationResult Join(string? pairingCode);
    SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve);
    SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential);
    SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential);
    /// <summary>Updates presence for the exact authenticated SignalR registration owner; presence does not count as session activity.</summary>
    bool SetSignalRPresence(Guid sessionId, Guid participantId, bool connected) => false;
    int CleanupExpiredSessions();
    /// <summary>Expires current sessions and drains bounded transitions discovered by earlier operations.</summary>
    IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents();
    SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential);
    AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential);
    // Resolve current membership only after a connection ticket has already been authenticated.
    AuthenticatedParticipant? ResolveTicketParticipant(Guid sessionId, Guid participantId);
    SignalingParticipantContext? ResolveSignalingContext(Guid sessionId, Guid participantId);
    SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential);
    SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false);
    RecoveryOperationResult StartOrJoinRecovery(Guid sessionId, Guid participantId, string? credential, long expectedRevision, RecoveryPurpose purpose) => new(SessionError.InvalidState);
    SessionOperationResult ReportRecoveryTransportLoss(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => SessionOperationResult.Fail(SessionError.InvalidState);
    SessionOperationResult ReportRecoveryReadiness(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => SessionOperationResult.Fail(SessionError.InvalidState);
    SessionOperationResult RequestReplacementNegotiation(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => SessionOperationResult.Fail(SessionError.InvalidState);
    SessionOperationResult CompleteRecovery(Guid sessionId, Guid participantId, string? credential, Guid cycleId, bool exhausted) => SessionOperationResult.Fail(SessionError.InvalidState);
    SessionOperationResult SettleSignalRRecoveryConnection(AuthenticatedParticipant participant, Guid cycleId,
        IReadOnlyCollection<Guid> currentlyConnectedParticipantIds) => SessionOperationResult.Fail(SessionError.InvalidState);
    SessionOperationResult ReadRecoveryState(Guid sessionId, Guid participantId, string? credential) => SessionOperationResult.Fail(SessionError.InvalidState);
    bool TryUseRecoveryTicketBudget(Guid sessionId, Guid participantId, string? credential, Guid cycleId) => false;
    RecoveryOperationResult ExecuteRecoveryOperation(Guid sessionId, Guid participantId, string? credential, RecoveryOperationCommand command) => new(SessionError.InvalidState);
    ConnectionTicketAuthorization? GetConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? requestedRecoveryCycleId) => null;
    bool IsConnectionTicketAuthorizationCurrent(AuthenticatedParticipant participant, Guid? recoveryCycleId) => false;
    bool TryConsumeConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? recoveryCycleId) => false;
    bool TryUseRecoveryTicketBudget(AuthenticatedParticipant participant, Guid cycleId) => false;
    TransferOperationResult AdmitTransfer(Guid sessionId, Guid participantId, string? credential, CreateTransferRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult ReadCurrentTransfer(Guid sessionId, Guid participantId, string? credential) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult ReadTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult DecideTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferDecisionRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult StartTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferStartRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult ReportTransferProgress(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferProgressRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult BeginTransferVerification(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferVerificationRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult ReportTransferOutcome(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferOutcomeRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    TransferOperationResult CancelTransfer(Guid sessionId, Guid participantId, string? credential, Guid transferId, TransferCancelRequest request) => TransferOperationResult.Fail(TransferError.InvalidState);
    IReadOnlyList<TransferCleanupEvent> CleanupExpiredTransfersWithEvents() => [];
}
