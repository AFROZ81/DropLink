using DropLink.Core.Sessions;
using Microsoft.AspNetCore.SignalR;

namespace DropLink.Api.RealTime;

public sealed class SessionNotificationPublisher(
    IHubContext<SessionHub> hub,
    ParticipantConnectionRegistry connections,
    IConnectionTicketStore tickets,
    ISessionManager sessions,
    SessionSignalingRelay signaling,
    ILogger<SessionNotificationPublisher> logger)
{
    private static readonly TimeSpan TerminalDeliveryLimit = TimeSpan.FromSeconds(1);

    public Task PairingRequestedAsync(SessionSnapshot session, Guid pendingParticipantId) =>
        NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.PairingRequested),
            new PairingRequestedNotification(session.SessionId, pendingParticipantId, session.Revision));

    public async Task PairingApprovedAsync(SessionSnapshot session, Guid approvedParticipantId)
    {
        var state = StateNotification(session);
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), state);
        await NotifyActiveAsync(session, approvedParticipantId, nameof(ISessionHubClient.PairingApproved),
            new PairingApprovedNotification(session.SessionId, approvedParticipantId, session.Status.ToString(), session.Revision));
        await NotifyActiveAsync(session, approvedParticipantId, nameof(ISessionHubClient.SessionStateChanged), state);
    }

    public async Task PairingRejectedAsync(SessionSnapshot session, Guid rejectedParticipantId, string reason)
    {
        signaling.RemoveParticipant(session.SessionId, rejectedParticipantId);
        await RevokeAndNotifyParticipantAsync(session.SessionId, rejectedParticipantId, nameof(ISessionHubClient.PairingRejected),
            new PairingRejectedNotification(session.SessionId, rejectedParticipantId, reason, session.Status.ToString(), session.Revision));
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), StateNotification(session));
    }

    public async Task PairingWithdrawnAsync(SessionSnapshot session, Guid withdrawnParticipantId)
    {
        signaling.RemoveParticipant(session.SessionId, withdrawnParticipantId);
        var notification = new PairingWithdrawnNotification(session.SessionId, withdrawnParticipantId, session.Status.ToString(), session.Revision);
        await RevokeAndNotifyParticipantAsync(session.SessionId, withdrawnParticipantId, nameof(ISessionHubClient.PairingWithdrawn), notification);
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.PairingWithdrawn), notification);
    }

    public async Task SessionStateChangedAsync(SessionSnapshot session)
    {
        if (session.Status == SessionStatus.Connected)
            signaling.MarkConnected(session.SessionId);
        var notification = StateNotification(session);
        foreach (var participantId in ParticipantIds(session))
            await NotifyActiveAsync(session, participantId, nameof(ISessionHubClient.SessionStateChanged), notification);
    }

    public async Task SessionTerminatedAsync(SessionSnapshot session)
    {
        signaling.RemoveSession(session.SessionId);
        tickets.RevokeSession(session.SessionId);
        var notification = new SessionTerminatedNotification(session.SessionId, session.Status.ToString(), session.Revision);
        foreach (var participantId in ParticipantIds(session))
            await RevokeAndNotifyParticipantAsync(session.SessionId, participantId, nameof(ISessionHubClient.SessionTerminated), notification);
    }

    public async Task CleanupTransitionAsync(SessionCleanupEvent transition)
    {
        if (transition.RemovedParticipantId is { } removedParticipantId)
        {
            signaling.RemoveParticipant(transition.Session.SessionId, removedParticipantId);
            await RevokeAndNotifyParticipantAsync(transition.Session.SessionId, removedParticipantId, nameof(ISessionHubClient.PairingRejected),
                new PairingRejectedNotification(transition.Session.SessionId, removedParticipantId, transition.Reason, transition.Session.Status.ToString(), transition.Session.Revision));
        }

        if (transition.Session.Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed)
            await SessionTerminatedAsync(transition.Session);
        else
            await NotifyActiveAsync(transition.Session, transition.Session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), StateNotification(transition.Session));
    }

    public Task RevokeStaleConnectionsAsync()
    {
        // Operation-level deadline enforcement can sweep a session before the periodic cleanup
        // service observes its transition. Reconcile the bounded registry against current state.
        foreach (var connection in connections.Snapshot())
        {
            if (sessions.ResolveTicketParticipant(connection.SessionId, connection.ParticipantId) is not null ||
                !connections.TryRemove(connection.ConnectionId, connection.SessionId, connection.ParticipantId, out var removed) ||
                removed is null)
                continue;

            tickets.RevokeParticipant(connection.SessionId, connection.ParticipantId);
            signaling.RemoveParticipant(connection.SessionId, connection.ParticipantId);
            try { removed.Abort(); }
            catch (Exception exception)
            {
                logger.LogWarning("Stale SignalR connection abort failed; exception type {ExceptionType}.", exception.GetType().Name);
            }
        }
        return Task.CompletedTask;
    }

    private async Task NotifyActiveAsync(SessionSnapshot session, Guid participantId, string eventName, object payload)
    {
        if (sessions.ResolveTicketParticipant(session.SessionId, participantId) is not { } current ||
            current.SessionId != session.SessionId || current.ParticipantId != participantId ||
            !connections.TryGet(session.SessionId, participantId, out var connection) || connection is null)
            return;

        // Recheck after resolving the registry binding; connection identity is routing data, not authority.
        if (sessions.ResolveTicketParticipant(session.SessionId, participantId) != current ||
            !connections.TryGet(session.SessionId, participantId, out var currentConnection) ||
            currentConnection?.ConnectionId != connection.ConnectionId)
            return;

        await SendSafelyAsync(connection, eventName, payload);
    }

    private async Task RevokeAndNotifyParticipantAsync(Guid sessionId, Guid participantId, string eventName, object payload)
    {
        tickets.RevokeParticipant(sessionId, participantId);
        if (!connections.TryGet(sessionId, participantId, out var current) || current is null ||
            !connections.TryRemove(current.ConnectionId, sessionId, participantId, out var connection) || connection is null)
            return;

        // Removing the exact registry binding closes the authorization path before network work.
        // The terminal event is best effort; the connection is always aborted afterward.
        try
        {
            await SendRevocationSafelyAsync(connection, eventName, payload);
        }
        finally
        {
            try { connection.Abort(); }
            catch (Exception exception)
            {
                logger.LogWarning("SignalR connection abort failed for {EventName}; exception type {ExceptionType}.", eventName, exception.GetType().Name);
            }
        }
    }

    private async Task SendRevocationSafelyAsync(ParticipantConnection connection, string eventName, object payload)
    {
        Task? delivery = null;
        using var timeout = new CancellationTokenSource(TerminalDeliveryLimit);
        using var sendCancellation = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, connection.Revoked);
        try
        {
            delivery = hub.Clients.Client(connection.ConnectionId).SendCoreAsync(eventName, [payload], sendCancellation.Token);
            await delivery.WaitAsync(TerminalDeliveryLimit);
        }
        catch (TimeoutException)
        {
            sendCancellation.Cancel();
            if (delivery is { IsCompleted: false } pending)
                _ = pending.ContinueWith(static task => _ = task.Exception, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            logger.LogWarning("SignalR terminal notification timed out for {EventName}.", eventName);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            if (delivery is { IsCompleted: false } pending)
                _ = pending.ContinueWith(static task => _ = task.Exception, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            logger.LogWarning("SignalR terminal notification timed out for {EventName}.", eventName);
        }
        catch (Exception exception)
        {
            logger.LogWarning("SignalR terminal notification failed for {EventName}; exception type {ExceptionType}.", eventName, exception.GetType().Name);
        }
    }

    private async Task SendSafelyAsync(ParticipantConnection connection, string eventName, object payload)
    {
        try
        {
            await hub.Clients.Client(connection.ConnectionId).SendCoreAsync(eventName, [payload], connection.Revoked);
        }
        catch (Exception exception)
        {
            logger.LogWarning("SignalR notification delivery failed for {EventName}; exception type {ExceptionType}.",
                eventName, exception.GetType().Name);
        }
    }

    private static SessionStateChangedNotification StateNotification(SessionSnapshot session) =>
        new(session.SessionId, session.Status.ToString(), session.Revision);

    private static IEnumerable<Guid> ParticipantIds(SessionSnapshot session)
    {
        yield return session.Creator.ParticipantId;
        if (session.Joiner is { } joiner && joiner.ParticipantId != session.Creator.ParticipantId)
            yield return joiner.ParticipantId;
    }
}
