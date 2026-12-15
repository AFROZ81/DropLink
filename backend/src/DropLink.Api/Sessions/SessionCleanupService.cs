using DropLink.Core.Sessions;
using DropLink.Api.RealTime;

namespace DropLink.Api.Sessions;

public sealed class SessionCleanupService(ISessionManager sessions, SessionCleanupOptions options, TimeProvider timeProvider, IConnectionTicketStore? tickets = null, SessionNotificationPublisher? notifications = null, SessionSignalingRelay? signaling = null) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(options.Interval, timeProvider);
        while (!stoppingToken.IsCancellationRequested)
        {
            var transitions = sessions.CleanupExpiredSessionsWithEvents();
            if (notifications is not null)
            {
                foreach (var transition in transitions)
                    await notifications.CleanupTransitionAsync(transition);
            }
            tickets?.CleanupExpired();
            signaling?.CleanupExpiredState();
            if (notifications is not null)
                await notifications.RevokeStaleConnectionsAsync();
            if (!await timer.WaitForNextTickAsync(stoppingToken)) break;
        }
    }
}
