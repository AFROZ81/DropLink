using DropLink.Core.Sessions;

namespace DropLink.Api.Sessions;

public sealed class SessionCleanupService(ISessionManager sessions, SessionCleanupOptions options, TimeProvider timeProvider) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(options.Interval, timeProvider);
        while (!stoppingToken.IsCancellationRequested)
        {
            sessions.CleanupExpiredSessions();
            if (!await timer.WaitForNextTickAsync(stoppingToken)) break;
        }
    }
}
