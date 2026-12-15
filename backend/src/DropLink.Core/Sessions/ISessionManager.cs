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
    IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents();
    SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential);
    AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential);
    // Resolve current membership only after a connection ticket has already been authenticated.
    AuthenticatedParticipant? ResolveTicketParticipant(Guid sessionId, Guid participantId);
    SignalingParticipantContext? ResolveSignalingContext(Guid sessionId, Guid participantId);
    SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential);
    SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false);
}
