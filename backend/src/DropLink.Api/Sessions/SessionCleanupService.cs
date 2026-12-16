using DropLink.Core.Sessions;
using DropLink.Api.RealTime;

namespace DropLink.Api.Sessions;

public sealed class SessionCleanupService(ISessionManager sessions, SessionCleanupOptions options, TimeProvider timeProvider, IConnectionTicketStore? tickets = null, SessionNotificationPublisher? notifications = null, SessionSignalingRelay? signaling = null, ILogger<SessionCleanupService>? logger = null) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(options.Interval, timeProvider);
        while (!stoppingToken.IsCancellationRequested)
        {
            IReadOnlyList<SessionCleanupEvent> transitions = [];
            try { transitions = sessions.CleanupExpiredSessionsWithEvents(); }
            catch (Exception exception) { LogFailure("session expiration scan", exception); }

            foreach (var transition in transitions)
            {
                var terminal = transition.Session.Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed;
                if (terminal)
                {
                    RunCleanup(() => tickets?.RevokeSession(transition.Session.SessionId), "session ticket revocation");
                    RunCleanup(() => signaling?.RemoveSession(transition.Session.SessionId), "session signaling cleanup");
                }
                else if (transition.RemovedParticipantId is { } participantId)
                {
                    RunCleanup(() => tickets?.RevokeParticipant(transition.Session.SessionId, participantId), "participant ticket revocation");
                    RunCleanup(() => signaling?.RemoveParticipant(transition.Session.SessionId, participantId), "participant signaling cleanup");
                }

                if (notifications is not null)
                {
                    try { await notifications.CleanupTransitionAsync(transition); }
                    catch (Exception exception) { LogFailure("session lifecycle notification", exception); }
                }
            }

            RunCleanup(() => tickets?.CleanupExpired(), "expired ticket cleanup");
            RunCleanup(() => signaling?.CleanupExpiredState(), "expired signaling cleanup");
            if (notifications is not null)
            {
                try { await notifications.RevokeStaleConnectionsAsync(); }
                catch (Exception exception) { LogFailure("stale connection revocation", exception); }
            }
            if (!await timer.WaitForNextTickAsync(stoppingToken)) break;
        }
    }

    private void RunCleanup(Action cleanup, string operation)
    {
        try { cleanup(); }
        catch (Exception exception) { LogFailure(operation, exception); }
    }

    private void LogFailure(string operation, Exception exception) =>
        logger?.LogError("Background session cleanup failed during {Operation}; exception type {ExceptionType}.", operation, exception.GetType().Name);
}
