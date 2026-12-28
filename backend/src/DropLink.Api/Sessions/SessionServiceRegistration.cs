using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using SessionOptions = DropLink.Core.Sessions.SessionOptions;

namespace DropLink.Api.Sessions;

public static class SessionServiceRegistration
{
    public static IServiceCollection AddDropLinkSessions(this IServiceCollection services, IConfiguration configuration)
    {
        var section = configuration.GetSection("DropLink:Sessions");
        var defaults = SessionOptions.Default;
        var options = new SessionOptions(
            ReadDuration(section, "PairingCodeLifetime", defaults.PairingCodeLifetime),
            ReadDuration(section, "ApprovalLifetime", defaults.ApprovalLifetime),
            ReadDuration(section, "ConnectionLifetime", defaults.ConnectionLifetime),
            ReadDuration(section, "InactivityLifetime", defaults.InactivityLifetime),
            ReadInt(section, "MaximumSessions", defaults.MaximumSessions),
            ReadInt(section, "CodeAttempts", defaults.CodeAttempts));
        options.Validate();
        var cleanup = ReadDuration(section, "CleanupInterval", TimeSpan.FromSeconds(30));
        // A one-second floor avoids a configuration-driven busy cleanup loop; five minutes bounds stale-state delay.
        if (cleanup < TimeSpan.FromSeconds(1) || cleanup > TimeSpan.FromMinutes(5)) throw new InvalidOperationException("DropLink:Sessions:CleanupInterval must be between 1 second and 5 minutes.");

        var transferSection = configuration.GetSection("DropLink:Transfers");
        var transferDefaults = TransferOptions.Default;
        var transferOptions = new TransferOptions(
            ReadDuration(transferSection, "ConsentLifetime", transferDefaults.ConsentLifetime),
            ReadDuration(transferSection, "InactivityLifetime", transferDefaults.InactivityLifetime),
            ReadDuration(transferSection, "VerificationLifetime", transferDefaults.VerificationLifetime),
            ReadDuration(transferSection, "AcknowledgementLifetime", transferDefaults.AcknowledgementLifetime),
            ReadDuration(transferSection, "ReconciliationLifetime", transferDefaults.ReconciliationLifetime),
            ReadDuration(transferSection, "MaximumTransferLifetime", transferDefaults.MaximumTransferLifetime),
            ReadDuration(section, "AbsoluteLifetime", transferDefaults.AbsoluteSessionLifetime),
            ReadDuration(transferSection, "TerminalRetention", transferDefaults.TerminalRetention));
        transferOptions.Validate();

        services.AddSingleton(options);
        services.AddSingleton(transferOptions);
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<IPairingCodeGenerator, CryptographicPairingCodeGenerator>();
        services.AddSingleton<ICredentialService, CryptographicCredentialService>();
        services.AddSingleton<SessionSynchronization>();
        services.AddSingleton<InMemorySessionManager>();
        services.AddSingleton<ISessionManager>(sp => sp.GetRequiredService<InMemorySessionManager>());
        services.AddSingleton(new SessionCleanupOptions(cleanup));
        services.AddHostedService<SessionCleanupService>();
        return services;
    }

    private static TimeSpan ReadDuration(IConfigurationSection section, string key, TimeSpan fallback) =>
        string.IsNullOrWhiteSpace(section[key]) ? fallback : TimeSpan.TryParse(section[key], out var value) ? value : throw new InvalidOperationException($"DropLink:Sessions:{key} must be a valid duration.");
    private static int ReadInt(IConfigurationSection section, string key, int fallback) =>
        string.IsNullOrWhiteSpace(section[key]) ? fallback : int.TryParse(section[key], out var value) ? value : throw new InvalidOperationException($"DropLink:Sessions:{key} must be an integer.");
}

public sealed record SessionCleanupOptions(TimeSpan Interval);
