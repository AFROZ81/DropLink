namespace DropLink.Core.Sessions;

public interface IPairingCodeGenerator { string Generate(); }
public interface ISessionManager
{
    SessionOperationResult Create();
    SessionOperationResult Join(string? pairingCode);
    SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve);
    SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential);
    SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential);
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
